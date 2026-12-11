#!/usr/bin/env bash
# Manueller Studio-Betrieb; kein Einstiegspunkt des Runners.
# Prüft ein Container-Abbild genau nach Digest abgeschottet gegen eine Prüfdatei aus dem Repo.
set +x
set -euo pipefail
umask 077

label=com.budricks.studio-image-check
platform=linux/arm64
uid_gid=65532:65532
# root-Profil (#68, Entscheidung A in #49): nur mit Schalter --root-profile und nur für Checks mit "profile": "root".
# Startet das Abbild als root wie im OpenAI-Betrieb (runner/provider.ts), sonst mit derselben Abschottung wie alle Läufe.
# Capabilities: --cap-drop ALL plus genau diese drei:
#   SETUID, SETGID: setpriv im Entrypoint/Arbeiter wechselt damit zu pwuser.
#   KILL: Der Arbeiter (root) beendet bei Zeitüberschreitung die Prozessgruppe eines Werkzeugs, das als pwuser läuft
#         (image/openai-worker/exec.ts); ohne KILL verweigert der Kernel das Signal an eine fremde UID.
root_uid_gid=0:0
root_caps=(SETUID SETGID KILL)
# Wo der OpenAI-Pfad einen Schlüssel erwartet, steht nur dieser feste Platzhalter (nie ein Wert aus der Umgebung des
# Betreibers, daher immer NAME=Wert und nie "-e NAME"). Er erreicht keinen Anbieter: Der Lauf hat kein Netz.
key_placeholder=OPENAI_API_KEY=PLATZHALTER-studio-image-check-kein-schluessel
# UID von pwuser im Playwright-Basisimage (wie CONTAINER_UID in runner/main.ts und docs/stack.md).
pwuser_uid=1001
output_limit=4000
# tmpfs unter /tmp. Befehls-Checks: noexec. Testreihen (Entscheidung A in #49, 11.12.2026): ohne noexec, weil die Tests
# in ihren Temp-Ordnern ausführbare Fälschungen (z. B. gh, git, docker) anlegen und starten. nosuid, nodev und Größe
# bleiben; sonst ist die Abschottung gleich (read-only Wurzel, kein Netz, keine Mounts, Grenzen).
tmpfs_cmd=/tmp:rw,noexec,nosuid,nodev,size=64m
tmpfs_suite=/tmp:rw,exec,nosuid,nodev,size=64m
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
self="$here/$(basename -- "${BASH_SOURCE[0]}")"

fail() { echo "$*" >&2; exit 1; }
d() { docker --context colima-factory "$@"; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

usage='Aufruf: studio-image-check.sh [--root-profile] <name@sha256:<64 hex>> <Prüfdatei.json> <neuer Ergebnisordner>'
root_profile=false
if [[ "${1:-}" == --root-profile ]]; then root_profile=true; shift; fi
[[ $# == 3 ]] || fail "$usage"
ref=$1 checks=$2 out=$3

[[ "$ref" =~ ^([a-z0-9][a-z0-9._/:-]*)@(sha256:[0-9a-f]{64})$ ]] ||
  fail "Referenz muss einen Digest tragen (name@sha256:<64 hex>); ein Tag allein wird abgelehnt: $ref"
name=${BASH_REMATCH[1]} digest=${BASH_REMATCH[2]}
[[ "${name##*/}" == *:* ]] && name=${name%:*}
[[ "$(id -u)" != "${uid_gid%%:*}" ]] || fail "Betreiber-UID gleicht der Prüf-UID ${uid_gid%%:*}; UID-Trennung verletzt."

run_id= work= ids=() out_created=false finished=false
cleanup() {
  local rc=$? failed=0 id labeled
  trap - EXIT
  trap '' INT TERM HUP
  # Nur eigene Container: gemerkte IDs und Objekte mit dem Label dieses Laufs. Nie prune.
  if [[ -n "$run_id" ]]; then
    labeled=$(d ps -aq --filter "label=$label=$run_id") || failed=1
    for id in $labeled; do ids+=("$id"); done
  fi
  # -v: auch anonyme Volumes der eigenen Container entfernen.
  for id in ${ids[@]+"${ids[@]}"}; do d rm -f -v "$id" >/dev/null || failed=1; done
  if [[ -n "$work" ]]; then rm -rf -- "$work" || failed=1; fi
  # Unvollständige Ergebnisse dieses Laufs nicht liegen lassen.
  if "$out_created" && ! "$finished"; then rm -rf -- "$out" || failed=1; fi
  if (( failed )); then echo "Rückbau unvollständig; Objekte mit Label $label=$run_id von Hand entfernen." >&2; exit 1; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
work=$(mktemp -d)

[[ -f "$checks" && ! -L "$checks" ]] || fail "Prüfdatei fehlt oder ist keine reguläre Datei: $checks"
# Einmal einlesen: alle weiteren Schritte nutzen nur diese Kopie.
cp -- "$checks" "$work/checks.json"
spec="$work/checks.json"
# Format 1: {"version":1,"checks":[Check, …]} mit drei Arten von Checks:
#   Befehl im Container: {name, argv, expect?: "pass"|"fail", exit_code?, output_contains?, timeout_seconds?, profile?, user?}
#     profile: "nonroot" (Standard) oder "root" (root-Profil, nur mit Schalter --root-profile)
#     user (nur im Nicht-root-Profil): "65532:65532" (Standard) oder "pwuser" (Lesbarkeit wie im Job, #62), sonst abgelehnt.
#       Die Wahl steht in der Prüfdatei und damit über deren sha256 im Beleg. Zusammen mit "profile": "root" abgelehnt.
#   Testreihe im Container (#70): {name, test_suite: "/absoluter/Ordner/im/Abbild", test_files?: [Datei, …],
#     timeout_seconds?, profile?}. Führt alle Testdateien des Ordners im Abbild mit node --test aus; test_files sind
#     Dateien, die dort liegen müssen (fehlt eine, ist der Check rot). Siehe suite_script und suite_verdict.
#   eingebauter Negativfall, vom Skript selbst ausgeführt: {name, builtin: "wrong-digest", expect?: "fail"}
# Pflicht ist mindestens ein Negativfall im Container (argv mit expect "fail"), der die Abschottung belegt; der eingebaute
# wrong-digest allein reicht nicht. Ein Negativfall im Container braucht exit_code oder output_contains (belegtes Scheitern).
# Optional oben: notes (nicht leere Liste nicht leerer Texte), z. B. was bewusst außerhalb des Abbilds belegt wird.
# Unbekannte Felder werden abgelehnt.
problem=$(jq -r '
  def check_problems:
    (if has("builtin") then ["name", "builtin", "expect"]
     elif has("test_suite") then ["name", "test_suite", "test_files", "timeout_seconds", "profile"]
     else ["name", "argv", "expect", "exit_code", "output_contains", "timeout_seconds", "profile", "user"] end) as $allowed
    | (keys - $allowed) as $extra
    | if ($extra | length) > 0 then "unbekannte Felder \($extra | join(", "))"
      elif (.name | type) != "string" or (.name | test("^[A-Za-z0-9._-]{1,64}$") | not) then "name fehlt oder ist ungültig ([A-Za-z0-9._-], 1–64 Zeichen)"
      elif has("builtin") and .builtin != "wrong-digest" then "builtin muss \"wrong-digest\" sein"
      elif has("builtin") and has("expect") and .expect != "fail" then "eingebaute Fälle sind Negativfälle (expect \"fail\")"
      elif has("builtin") then empty
      elif has("test_suite") and ((.test_suite | type) != "string" or (.test_suite | test("^(/[A-Za-z0-9._-]+)+/?$") | not) or (.test_suite | test("(^|/)\\.\\.?(/|$)"))) then "test_suite muss ein absoluter Ordner im Abbild sein ([A-Za-z0-9._-], ohne . und ..)"
      elif has("test_files") and ((.test_files | type) != "array" or (.test_files | length) == 0 or any(.test_files[]; type != "string" or (test("^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$") | not) or test("(^|/)\\.\\.?(/|$)"))) then "test_files muss eine nicht leere Liste relativer Dateinamen sein (ohne . und ..)"
      elif has("expect") and .expect != "pass" and .expect != "fail" then "expect muss \"pass\" oder \"fail\" sein"
      elif (has("test_suite") | not) and ((.argv | type) != "array" or (.argv | length) == 0 or any(.argv[]; type != "string")) then "argv muss eine nicht leere Liste von Zeichenketten sein"
      elif (has("test_suite") | not) and ((.argv[0] | length) == 0 or (.argv[0] | startswith("-"))) then "argv[0] muss ein Befehl sein"
      elif has("exit_code") and ((.exit_code | type) != "number" or .exit_code != (.exit_code | floor) or .exit_code < 0 or .exit_code > 255) then "exit_code muss eine ganze Zahl 0–255 sein"
      elif .expect == "fail" and has("exit_code") and .exit_code == 0 then "Negativfall braucht exit_code 1–255 oder keinen"
      elif .expect == "fail" and (has("exit_code") or has("output_contains") | not) then "Negativfall braucht exit_code oder output_contains als Beleg des Scheiterns"
      elif has("output_contains") and ((.output_contains | type) != "string" or .output_contains == "") then "output_contains muss eine nicht leere Zeichenkette sein"
      elif has("profile") and .profile != "root" and .profile != "nonroot" then "profile muss \"root\" oder \"nonroot\" sein"
      elif has("timeout_seconds") and ((.timeout_seconds | type) != "number" or .timeout_seconds != (.timeout_seconds | floor) or .timeout_seconds < 1 or .timeout_seconds > 600) then "timeout_seconds muss eine ganze Zahl 1–600 sein"
      elif has("user") and .user != "65532:65532" and .user != "pwuser" then "user muss \"65532:65532\" oder \"pwuser\" sein"
      elif has("user") and .profile == "root" then "user gibt es nur im Nicht-root-Profil; im root-Profil wechselt der Entrypoint selbst zu pwuser"
      else empty end;
  if type != "object" then "kein JSON-Objekt"
  elif (keys - ["version", "notes", "checks"]) != [] then "unbekannte Felder \(keys - ["version", "notes", "checks"] | join(", "))"
  elif .version != 1 then "version muss 1 sein"
  elif has("notes") and ((.notes | type) != "array" or (.notes | length) == 0 or any(.notes[]; type != "string" or . == "")) then "notes muss eine nicht leere Liste nicht leerer Texte sein"
  elif (.checks | type) != "array" or (.checks | length) == 0 then "checks muss eine nicht leere Liste sein"
  elif ([.checks[] | type] | any(. != "object")) then "jeder Check muss ein Objekt sein"
  else
    ([.checks | to_entries[] | (.value | check_problems) as $p | "Check \(.key + 1): \($p)"] | first // null)
    // (if ([.checks[].name] | length) != ([.checks[].name] | unique | length) then "Check-Namen müssen eindeutig sein" else empty end)
    // (if any(.checks[]; has("argv") and .expect == "fail") then empty
        else "mindestens ein Negativfall im Container fehlt (argv mit expect \"fail\"; builtin \"wrong-digest\" allein reicht nicht)" end)
    // empty
  end' "$spec" 2>/dev/null) || fail "Prüfdatei ist kein gültiges JSON: $checks"
[[ -z "$problem" ]] || fail "Prüfdatei ungültig ($checks): $problem"
root_names=$(jq -r '[.checks[] | select(.profile == "root") | .name] | join(", ")' "$spec")
"$root_profile" || [[ -z "$root_names" ]] ||
  fail "Prüfdatei verlangt das root-Profil für: $root_names. Abbruch vor jedem Containerlauf; nur ein Betreiber schaltet es ausdrücklich mit --root-profile ein (docs/studio-image-check.md)."
# Läuft ein Check als pwuser, darf der Betreiber auch nicht dessen UID haben (UID-Trennung wie bei 65532).
if jq -e 'any(.checks[]; .user == "pwuser")' "$spec" >/dev/null; then
  [[ "$(id -u)" != "$pwuser_uid" ]] || fail "Betreiber-UID gleicht der pwuser-UID $pwuser_uid eines Checks; UID-Trennung verletzt."
fi
[[ ! -e "$out" && ! -L "$out" ]] || fail "Ergebnisordner existiert bereits; er muss frisch sein: $out"
[[ -d "$(dirname -- "$out")" ]] || fail "Elternordner des Ergebnisordners fehlt: $out"

# Prüfdatei aus dem Repo, unverändert gegenüber dem Skript-Commit.
top=$(git -C "$here" rev-parse --show-toplevel)
commit=$(git -C "$here" rev-parse HEAD)
checks_abs="$(cd -- "$(dirname -- "$checks")" && pwd)/$(basename -- "$checks")"
case "$checks_abs" in "$top"/*) ;; *) fail "Prüfdatei liegt nicht im Repo $top: $checks";; esac
checks_rel=${checks_abs#"$top"/}
git -C "$top" ls-files --error-unmatch -- "$checks_rel" >/dev/null 2>&1 ||
  fail "Prüfdatei ist nicht von git verfolgt (untracked oder ignoriert); nur eingecheckte Stände prüfen: $checks"
dirty=$(git -C "$here" status --porcelain --untracked-files=all -- "$self" "$checks_abs")
[[ -z "$dirty" ]] || fail "Skript oder Prüfdatei weicht vom Commit $commit ab; nur eingecheckte Stände prüfen."
checks_sha=$(sha256 "$spec" | cut -d' ' -f1)
run_id=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')

# Digest- und Plattform-Tor: Erfolg nur, wenn genau dieser Digest lokal liegt und die Plattform stimmt.
# Meldet nur eigene Texte und die Fehlerausgabe von docker, nie die Inspect-Daten (Config.Env u. a.).
image_gate() {
  local ref=$1 name=$2 digest=$3 info image_platform
  info=$(d image inspect --format '{{json .}}' "$ref") || { echo "Abbild $ref ist im lokalen Speicher nicht vorhanden."; return 1; }
  # Treffer: Registry-Digest desselben Namens oder (lokal gebaut) die Abbild-ID selbst.
  jq -e --arg name "$name" --arg digest "$digest" '
    .Id == $digest or any(.RepoDigests[]?; . == "\($name)@\($digest)" or endswith("/\($name)@\($digest)"))' \
    <<< "$info" >/dev/null || { echo "Digest $digest passt nicht zum lokalen Abbild $name."; return 1; }
  image_platform=$(jq -r '"\(.Os)/\(.Architecture)"' <<< "$info")
  [[ "$image_platform" == "$platform" ]] || { echo "Plattform $image_platform statt $platform."; return 1; }
  echo "Abbild $ref angenommen (Digest und Plattform passen)."
}
gate_message=$(image_gate "$ref" "$name" "$digest" 2>&1) || fail "$gate_message Abbruch vor dem Containerlauf."

# Ein Check-Ergebnis anhängen. Die Ausgabe ($work/output) wird erst redigiert, dann auf $output_limit Zeichen gekürzt.
# Redigiert: Zuweisungen an Umgebungsvariablen (NAME=…), Schlüssel-/Token-/Passwort-Felder jeder Schreibweise (auch
# JSON/YAML wie "api_key": "…" oder token: …, und Schlüsselwort mit Leerraum wie TOKEN …) und
# typische Geheimnisformen (GitHub-, OpenAI-/Anthropic-, AWS-, Slack-Token, Bearer/Basic, JWT, private Schlüssel).
record() { # name expect builtin exit_code passed timed_out profile [test_suite-JSON] [user]
  head -c 1048576 "$work/output" > "$work/head"
  jq -cn --arg name "$1" --arg expect "$2" --arg builtin "$3" --argjson code "$4" --argjson passed "$5" \
    --argjson timed_out "$6" --arg profile "$7" --argjson suite "${8:-null}" --arg user "${9:-}" \
    --rawfile output "$work/head" --argjson limit "$output_limit" '
    def r: "[REDIGIERT]";
    ($output
      | gsub("-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)"; r)
      | gsub("(?<k>(?i:bearer|basic))\\s+[A-Za-z0-9._~+/=-]{8,}"; "\(.k) " + r)
      | gsub("\\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|(AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*)"; r)
      | gsub("(?<k>\\b[A-Z_][A-Z0-9_]*=)[^\\s]*"; "\(.k)" + r)
      | gsub("(?<k>(?i:\"?[A-Za-z0-9_.-]*(key|token|secret|passw(or)?d|pwd|credential|auth)[A-Za-z0-9_.-]*\"?)\\s*[:=]\\s*)(?!\"?\\[REDIGIERT\\])(\"[^\"\\n]*\"|[^\\s]+)"; "\(.k)" + r)
      | gsub("(?<k>\\b(?i:[A-Za-z0-9_.-]*(key|token|secret|passw(or)?d|pwd|credential|auth)[A-Za-z0-9_.-]*)[ \\t]+)(?!\\[REDIGIERT\\])[^\\s]+"; "\(.k)" + r)
    ) as $clean
    | {name: $name, expect: $expect} + (if $builtin != "" then {builtin: $builtin} else {} end)
      + {profile: $profile} + (if $user != "" then {user: $user} else {} end)
      + (if $suite != null then {test_suite: $suite} else {} end) + {exit_code: $code, result: (if $passed then "pass" else "fail" end),
         output: $clean[:$limit], output_truncated: (($clean | length) > $limit)}
      + (if $timed_out then {timed_out: true} else {} end)' >> "$work/results.jsonl"
}

# Testreihe (#70): läuft im Container mit leerer Umgebung. Wählt alle Testdateien (*.test.ts/.mts/.js/.mjs) aus dem Ordner
# im Abbild, damit keine Datei unbemerkt fehlt; fehlt eine erwartete Datei (test_files) oder gibt es keine, Exit 3 ohne
# Zusammenfassung (rot). Der TAP-Reporter schreibt am Ende die Zusammenfassung "# tests N", "# pass N", … .
suite_script='dir=$1; shift
cd -- "$dir" || { echo "Testreihe: Ordner $dir fehlt im Abbild." >&2; exit 3; }
for f in "$@"; do [[ -f "$f" ]] || { echo "Testreihe: erwartete Testdatei fehlt: $dir/$f" >&2; exit 3; }; done
mapfile -t files < <(find . -type f \( -name "*.test.ts" -o -name "*.test.mts" -o -name "*.test.js" -o -name "*.test.mjs" \) -not -path "*/node_modules/*" | LC_ALL=C sort)
(( ${#files[@]} > 0 )) || { echo "Testreihe: keine Testdateien in $dir." >&2; exit 3; }
echo "Testreihe $dir: ${#files[@]} Testdateien: ${files[*]}"
exec node --experimental-strip-types --no-warnings --test --test-reporter=tap "${files[@]}"'
# Zählung aus der vollständigen Ausgabe, also vor dem Redigieren und Kürzen in record(). Es gilt der letzte
# Zusammenfassungsblock (nicht eingerückt); fehlt eine Zahl, sind alle Zählungen null (fehlende Zusammenfassung).
suite_counts() { # Ordner Exitcode → JSON {name, tests, pass, fail, skipped, cancelled, todo, exit_code}
  awk '/^# (tests|pass|fail|skipped|cancelled|todo) [0-9]+$/ { n[$2] = $3 }
    END { for (k in n) print k, n[k] }' "$work/output" |
    jq -cRn --arg name "$1" --argjson code "$2" '
      [inputs | split(" ") | {(.[0]): (.[1] | tonumber)}] | add // {} | . as $n
      | ["tests", "pass", "fail", "skipped", "cancelled", "todo"] as $keys
      | (all($keys[]; $n[.] != null)) as $complete
      | {name: $name} + ([$keys[] | {(.): (if $complete then $n[.] else null end)}] | add) + {exit_code: $code}'
}
# Grün nur bei Exit 0, mindestens einem Test, 0 fehlgeschlagenen, übersprungenen, abgebrochenen und offenen Tests.
suite_json() { [[ -z "$suite" ]] || suite_counts "$suite" "$1"; } # leer bei Checks ohne test_suite
suite_verdict() { # JSON aus suite_counts → true|false
  jq -r '.exit_code == 0 and .tests != null and .tests >= 1 and .fail == 0 and .skipped == 0 and .cancelled == 0 and .todo == 0' <<< "$1"
}

mkdir -- "$out"
out_created=true
count=$(jq '.checks | length' "$spec")
: > "$work/results.jsonl"
for ((i = 0; i < count; i++)); do
  check_name=$(jq -r ".checks[$i].name" "$spec")
  builtin=$(jq -r ".checks[$i].builtin // \"\"" "$spec")
  expect=$(jq -r ".checks[$i] | if has(\"builtin\") then \"fail\" else .expect // \"pass\" end" "$spec")
  if [[ "$builtin" == wrong-digest ]]; then
    # Bewusst falscher Digest (aus dem echten abgeleitet, also sicher verschieden): das Tor MUSS ablehnen.
    wrong="sha256:$(printf '%s' "$digest" | sha256 | cut -d' ' -f1)"
    code=0
    image_gate "$name@$wrong" "$name" "$wrong" > "$work/output" 2>&1 || code=1
    passed=false
    [[ "$code" == 0 ]] || passed=true
    record "$check_name" "$expect" "$builtin" "$code" "$passed" false none
    continue
  fi
  suite=$(jq -r ".checks[$i].test_suite // \"\"" "$spec")
  # argv NUL-getrennt lesen (auch Zeilenumbrüche bleiben ein Argument; läuft unter macOS-Bash 3.2).
  argv=()
  if [[ -n "$suite" ]]; then
    argv=(/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp GIT_ALLOW_PROTOCOL=file bash -euo pipefail -c "$suite_script" testreihe "$suite")
    while IFS= read -r -d '' arg; do argv+=("$arg"); done < <(jq -j ".checks[$i].test_files // [] | .[] | (., \"\\u0000\")" "$spec")
  else
    while IFS= read -r -d '' arg; do argv+=("$arg"); done < <(jq -j ".checks[$i].argv[] | (., \"\\u0000\")" "$spec")
  fi
  want_exit=$(jq -r ".checks[$i].exit_code // (if \"$expect\" == \"fail\" then \"\" else 0 end)" "$spec")
  want_output=$(jq -r ".checks[$i].output_contains // \"\"" "$spec")
  timeout=$(jq -r ".checks[$i].timeout_seconds // 60" "$spec")
  profile=$(jq -r ".checks[$i].profile // \"nonroot\"" "$spec")
  # Nutzer im Nicht-root-Profil (#62): Standard 65532:65532 oder pwuser; im root-Profil leer (es gilt profile).
  user=""
  [[ "$profile" == root ]] || user=$(jq -r --arg default "$uid_gid" ".checks[$i].user // \$default" "$spec")
  if [[ "$profile" == root ]]; then
    user_args=(--user "$root_uid_gid" --cap-drop ALL)
    for cap in "${root_caps[@]}"; do user_args+=(--cap-add "$cap"); done
    user_args+=(--env "$key_placeholder")
  else
    user_args=(--user "$user" --cap-drop ALL)
  fi
  tmpfs=$tmpfs_cmd
  [[ -z "$suite" ]] || tmpfs=$tmpfs_suite

  # Scheitert create oder start, ist der Check rot (Fehlermeldung von docker als Ausgabe); der Lauf geht weiter.
  if ! id=$(d create --name "sf-image-check-$run_id-$((i + 1))" --label "$label=$run_id" \
    --pull never --platform "$platform" --network none "${user_args[@]}" \
    --read-only --tmpfs "$tmpfs" --workdir /tmp \
    --security-opt no-new-privileges \
    --memory 512m --memory-swap 512m --pids-limit 256 --cpus 1 \
    --entrypoint "${argv[0]}" "$ref" "${argv[@]:1}" 2> "$work/output"); then
    record "$check_name" "$expect" "" null false false "$profile" "$(suite_json null)" "$user"
    continue
  fi
  ids+=("$id")
  if ! d start "$id" > /dev/null 2> "$work/output"; then
    d rm -f -v "$id" >/dev/null
    ids=("${ids[@]:0:${#ids[@]}-1}")
    record "$check_name" "$expect" "" null false false "$profile" "$(suite_json null)" "$user"
    continue
  fi
  deadline=$((SECONDS + timeout)) timed_out=false
  while :; do
    read -r state code < <(d container inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$id")
    [[ "$state" == exited || "$state" == dead ]] && break
    if (( SECONDS >= deadline )); then
      d kill "$id" >/dev/null || true
      timed_out=true code=null
      break
    fi
    sleep 1
  done
  d logs "$id" > "$work/output" 2>&1
  d rm -f -v "$id" >/dev/null
  ids=("${ids[@]:0:${#ids[@]}-1}")

  passed=false
  counts=$(suite_json "$code")
  # Positivfall: genau der erwartete Exitcode. Negativfall: belegtes Scheitern (≠ 0, ggf. genau exit_code);
  # eine Zeitüberschreitung belegt kein Scheitern und ist immer rot.
  if "$timed_out"; then
    :
  elif [[ -n "$suite" ]]; then
    passed=$(suite_verdict "$counts")
  else
    if [[ "$expect" == pass && "$code" == "$want_exit" ]] ||
      [[ "$expect" == fail && "$code" != 0 && ( -z "$want_exit" || "$code" == "$want_exit" ) ]]; then
      if [[ -z "$want_output" ]] || grep -Fq -- "$want_output" "$work/output"; then passed=true; fi
    fi
  fi
  record "$check_name" "$expect" "" "$code" "$passed" "$timed_out" "$profile" "${counts:-null}" "$user"
done

jq -s --arg image "$ref" --arg digest "$digest" --arg platform "$platform" \
  --arg timestamp "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg commit "$commit" \
  --arg checks_path "$checks_rel" --arg checks_sha "$checks_sha" --argjson root_profile "$root_profile" '
  {format: 1, image: $image, digest: $digest, platform: $platform, timestamp: $timestamp,
   script_commit: $commit, checks_file: {path: $checks_path, sha256: $checks_sha}, root_profile: $root_profile,
   result: (if all(.[]; .result == "pass") then "pass" else "fail" end), checks: .}' \
  "$work/results.jsonl" > "$out/result.json"
(cd -- "$out" && sha256 result.json > result.json.sha256)
finished=true

overall=$(jq -r .result "$out/result.json")
echo "Ergebnis: $([[ "$overall" == pass ]] && echo grün || echo rot) – $out/result.json"
cat "$out/result.json.sha256"
[[ "$overall" == pass ]]
