#!/usr/bin/env bash
# Manueller Studio-Betrieb; kein Einstiegspunkt des Runners.
# Prüft ein Container-Abbild genau nach Digest abgeschottet gegen eine Prüfdatei aus dem Repo.
set +x
set -euo pipefail
umask 077

label=com.budricks.studio-image-check
platform=linux/arm64
uid_gid=65532:65532
output_limit=4000
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
self="$here/$(basename -- "${BASH_SOURCE[0]}")"

fail() { echo "$*" >&2; exit 1; }
d() { docker --context colima-factory "$@"; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

usage='Aufruf: studio-image-check.sh <name@sha256:<64 hex>> <Prüfdatei.json> <neuer Ergebnisordner>'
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
  for id in ${ids[@]+"${ids[@]}"}; do d rm -f "$id" >/dev/null || failed=1; done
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
# Format 1: {"version":1,"checks":[{name, argv, exit_code?, output_contains?, timeout_seconds?}]}.
# Unbekannte Felder werden abgelehnt; spätere Formate (z. B. eingebaute Negativfälle) erweitern gezielt.
problem=$(jq -r '
  def check_problems:
    (keys - ["name", "argv", "exit_code", "output_contains", "timeout_seconds"]) as $extra
    | if ($extra | length) > 0 then "unbekannte Felder \($extra | join(", "))"
      elif (.name | type) != "string" or (.name | test("^[A-Za-z0-9._-]{1,64}$") | not) then "name fehlt oder ist ungültig ([A-Za-z0-9._-], 1–64 Zeichen)"
      elif (.argv | type) != "array" or (.argv | length) == 0 or any(.argv[]; type != "string") then "argv muss eine nicht leere Liste von Zeichenketten sein"
      elif (.argv[0] | length) == 0 or (.argv[0] | startswith("-")) then "argv[0] muss ein Befehl sein"
      elif has("exit_code") and ((.exit_code | type) != "number" or .exit_code != (.exit_code | floor) or .exit_code < 0 or .exit_code > 255) then "exit_code muss eine ganze Zahl 0–255 sein"
      elif has("output_contains") and ((.output_contains | type) != "string" or .output_contains == "") then "output_contains muss eine nicht leere Zeichenkette sein"
      elif has("timeout_seconds") and ((.timeout_seconds | type) != "number" or .timeout_seconds != (.timeout_seconds | floor) or .timeout_seconds < 1 or .timeout_seconds > 600) then "timeout_seconds muss eine ganze Zahl 1–600 sein"
      else empty end;
  if type != "object" then "kein JSON-Objekt"
  elif (keys - ["version", "checks"]) != [] then "unbekannte Felder \(keys - ["version", "checks"] | join(", "))"
  elif .version != 1 then "version muss 1 sein"
  elif (.checks | type) != "array" or (.checks | length) == 0 then "checks muss eine nicht leere Liste sein"
  elif ([.checks[] | type] | any(. != "object")) then "jeder Check muss ein Objekt sein"
  else
    ([.checks | to_entries[] | (.value | check_problems) as $p | "Check \(.key + 1): \($p)"] | first // null)
    // (if ([.checks[].name] | length) != ([.checks[].name] | unique | length) then "Check-Namen müssen eindeutig sein" else empty end)
    // empty
  end' "$spec" 2>/dev/null) || fail "Prüfdatei ist kein gültiges JSON: $checks"
[[ -z "$problem" ]] || fail "Prüfdatei ungültig ($checks): $problem"
[[ ! -e "$out" && ! -L "$out" ]] || fail "Ergebnisordner existiert bereits; er muss frisch sein: $out"
[[ -d "$(dirname -- "$out")" ]] || fail "Elternordner des Ergebnisordners fehlt: $out"

# Prüfdatei aus dem Repo, unverändert gegenüber dem Skript-Commit.
top=$(git -C "$here" rev-parse --show-toplevel)
commit=$(git -C "$here" rev-parse HEAD)
checks_abs="$(cd -- "$(dirname -- "$checks")" && pwd)/$(basename -- "$checks")"
case "$checks_abs" in "$top"/*) ;; *) fail "Prüfdatei liegt nicht im Repo $top: $checks";; esac
checks_rel=${checks_abs#"$top"/}
dirty=$(git -C "$here" status --porcelain --untracked-files=all -- "$self" "$checks_abs")
[[ -z "$dirty" ]] || fail "Skript oder Prüfdatei weicht vom Commit $commit ab; nur eingecheckte Stände prüfen."
checks_sha=$(sha256 "$spec" | cut -d' ' -f1)
run_id=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')

# Digest- und Plattform-Tor vor jedem Containerlauf.
info=$(d image inspect --format '{{json .}}' "$ref") || fail "Abbild $ref ist im lokalen Speicher nicht vorhanden."
# Treffer: Registry-Digest desselben Namens oder (lokal gebaut) die Abbild-ID selbst.
jq -e --arg name "$name" --arg digest "$digest" '
  .Id == $digest or any(.RepoDigests[]?; . == "\($name)@\($digest)" or endswith("/\($name)@\($digest)"))' \
  <<< "$info" >/dev/null || fail "Digest $digest passt nicht zum lokalen Abbild $name; Abbruch vor dem Containerlauf."
image_platform=$(jq -r '"\(.Os)/\(.Architecture)"' <<< "$info")
[[ "$image_platform" == "$platform" ]] || fail "Plattform $image_platform statt $platform; Abbruch vor dem Containerlauf."

mkdir -- "$out"
out_created=true
count=$(jq '.checks | length' "$spec")
: > "$work/results.jsonl"
for ((i = 0; i < count; i++)); do
  check_name=$(jq -r ".checks[$i].name" "$spec")
  # argv NUL-getrennt lesen (auch Zeilenumbrüche bleiben ein Argument; läuft unter macOS-Bash 3.2).
  argv=()
  while IFS= read -r -d '' arg; do argv+=("$arg"); done < <(jq -j ".checks[$i].argv[] | (., \"\\u0000\")" "$spec")
  want_exit=$(jq -r ".checks[$i].exit_code // 0" "$spec")
  want_output=$(jq -r ".checks[$i].output_contains // \"\"" "$spec")
  timeout=$(jq -r ".checks[$i].timeout_seconds // 60" "$spec")

  id=$(d create --name "sf-image-check-$run_id-$((i + 1))" --label "$label=$run_id" \
    --pull never --platform "$platform" --network none --user "$uid_gid" \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m --workdir /tmp \
    --cap-drop ALL --security-opt no-new-privileges \
    --memory 512m --memory-swap 512m --pids-limit 256 --cpus 1 \
    --entrypoint "${argv[0]}" "$ref" "${argv[@]:1}")
  ids+=("$id")
  d start "$id" >/dev/null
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
  d rm -f "$id" >/dev/null
  ids=("${ids[@]:0:${#ids[@]}-1}")

  head -c "$output_limit" "$work/output" > "$work/short"
  truncated=false
  (( $(wc -c < "$work/output") > output_limit )) && truncated=true
  passed=false
  if ! "$timed_out" && [[ "$code" == "$want_exit" ]]; then
    if [[ -z "$want_output" ]] || grep -Fq -- "$want_output" "$work/output"; then passed=true; fi
  fi
  jq -cn --arg name "$check_name" --argjson code "$code" --argjson passed "$passed" \
    --rawfile output "$work/short" --argjson truncated "$truncated" --argjson timed_out "$timed_out" \
    '{name: $name, exit_code: $code, result: (if $passed then "pass" else "fail" end), output: $output, output_truncated: $truncated}
     + (if $timed_out then {timed_out: true} else {} end)' >> "$work/results.jsonl"
done

jq -s --arg image "$ref" --arg digest "$digest" --arg platform "$platform" \
  --arg timestamp "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg commit "$commit" \
  --arg checks_path "$checks_rel" --arg checks_sha "$checks_sha" '
  {format: 1, image: $image, digest: $digest, platform: $platform, timestamp: $timestamp,
   script_commit: $commit, checks_file: {path: $checks_path, sha256: $checks_sha},
   result: (if all(.[]; .result == "pass") then "pass" else "fail" end), checks: .}' \
  "$work/results.jsonl" > "$out/result.json"
(cd -- "$out" && sha256 result.json > result.json.sha256)
finished=true

overall=$(jq -r .result "$out/result.json")
echo "Ergebnis: $([[ "$overall" == pass ]] && echo grün || echo rot) – $out/result.json"
cat "$out/result.json.sha256"
[[ "$overall" == pass ]]
