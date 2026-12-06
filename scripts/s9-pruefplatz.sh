#!/usr/bin/env bash
# Nur auf dem gesondert freigegebenen lokalen Linux-Prüfexecutor starten.
set -euo pipefail
umask 077
export LC_ALL=C
ulimit -c 0

if [[ ! ${2:-} =~ ^[0-9a-f]{40}$ ]] ||
   ! [[ ( $# == 4 && $4 == --build-only ) || ( $# == 5 && $4 == --validated-build ) ]]; then
  echo 'Aufruf (nur offline): bash s9-pruefplatz.sh <lokales Git-Repo> <volle PR-Head-SHA> <neuer Belegordner> {--build-only | --validated-build <Stufe-1-status.txt>}' >&2
  exit 2
fi
repo=$1 sha=$2 mode=${4:-}
# Kein Git-Fetch, kein Checkout, keine Daten aus dem Arbeitsbaum übernehmen.
[[ $(git --no-replace-objects -C "$repo" rev-parse --verify "$sha^{commit}") == "$sha" ]]
mkdir -- "$3"
out=$(realpath -- "$3")
scratch=$(mktemp -d "$out/.s9-XXXXXXXXXXXX")
run=s9-${scratch##*-}
tag="s9-pruefplatz:$run"
result=incomplete stage=archiv
build_exit=not-run test_exit=not-run cleanup_exit=0
archive_sha256=unavailable image=unavailable revision=unavailable expected_image=unavailable
owns_tag=0 test_started=0

# Keine Zugangsdaten, Docker-Kontexte, Proxies oder Buildx-Zielwahl vom Aufrufer erben.
# PATH muss am Executor ausschließlich aus vertrauenswürdigen Systempfaden bestehen.
docker_env=(env -i PATH="$PATH" LC_ALL=C HOME="$scratch/home" DOCKER_CONFIG="$scratch/config"
  DOCKER_HOST=unix:///var/run/docker.sock DOCKER_BUILDKIT=1)
bounded() (
  # GNU Bash: 8192 KiB pro Protokolldatei, kein Weiterlaufen bei voller Ausgabe.
  ulimit -f 8192
  timeout --kill-after=5s "$@"
)
finish() {
  local rc=$? ids='' tagged=''
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  # Nur Objekte dieser Ausführung. IDs statt Namen zum Entfernen der Container.
  if (( test_started )); then
    ids=$(bounded 20s "${docker_env[@]}" docker container ls -aq --no-trunc --filter "label=io.software-factory.s9=$run" 2>>"$out/cleanup.log")
    if (( $? != 0 )); then cleanup_exit=1
    elif [[ -n $ids ]]; then
      if [[ $ids =~ ^[0-9a-f]{64}$ ]]; then
        bounded 20s "${docker_env[@]}" docker container rm -f "$ids" >>"$out/cleanup.log" 2>&1 || cleanup_exit=1
      else cleanup_exit=1
      fi
    fi
  fi
  if (( owns_tag )); then
    tagged=$(bounded 20s "${docker_env[@]}" docker image ls -q --no-trunc "$tag" 2>>"$out/cleanup.log")
    if (( $? != 0 )); then cleanup_exit=1
    elif [[ -n $tagged ]]; then
      if [[ $tagged =~ ^sha256:[0-9a-f]{64}$ ]]; then
        bounded 20s "${docker_env[@]}" docker image rm "$tag" >>"$out/cleanup.log" 2>&1 || cleanup_exit=1
      else cleanup_exit=1
      fi
    fi
  fi
  rm -rf -- "$scratch" || cleanup_exit=1
  if (( cleanup_exit != 0 )); then result=incomplete; stage=bereinigung; rc=1; fi
  printf '%s\n' "result=$result" "stage=$stage" "commit=$sha" "archive_sha256=$archive_sha256" \
    "image=$image" "expected_image=$expected_image" "revision=$revision" "container_label=io.software-factory.s9=$run" "image_tag=$tag" \
    "build_exit=$build_exit" "test_exit=$test_exit" "cleanup_exit=$cleanup_exit" >"$out/status.tmp" &&
    mv -- "$out/status.tmp" "$out/status.txt" || rc=1
  printf 'S-9: %s (%s). Beleg: %s\n' "$result" "$stage" "$out"
  exit "$rc"
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -- "$scratch/home" "$scratch/config" "$scratch/src"
: >"$out/cleanup.log"
timeout --kill-after=5s 30s git --no-replace-objects -C "$repo" archive --format=tar "$sha" >"$scratch/source.tar"
archive_sha256=$(sha256sum <"$scratch/source.tar")
archive_sha256=${archive_sha256%% *}
tar -xf "$scratch/source.tar" -C "$scratch/src"
cmp -- "$0" "$scratch/src/scripts/s9-pruefplatz.sh"

if [[ $mode == --validated-build ]]; then
  stage=freigabebindung
  # Privates, vom Betreiber geprüftes Stufe-1-Protokoll als Daten lesen, nie ausführen.
  [[ -f $5 && ! -L $5 ]]
  bounded 5s head -c 4097 -- "$5" >"$scratch/validated-status"
  [[ $(wc -c <"$scratch/validated-status") -le 4096 ]]
  expected_image=$(awk -v sha="$sha" -v archive="$archive_sha256" '
    BEGIN {
      want["result"] = "build-only-complete"; want["stage"] = "build-validiert"
      want["commit"] = sha; want["revision"] = sha; want["archive_sha256"] = archive
      want["build_exit"] = "0"; want["test_exit"] = "not-run"; want["cleanup_exit"] = "0"
    }
    {
      sep = index($0, "=")
      if (!sep) next
      key = substr($0, 1, sep - 1); value = substr($0, sep + 1)
      if (key in want) {
        if (++seen[key] != 1 || ("x" value) != ("x" want[key])) invalid = 1
      } else if (key == "image") {
        if (++images != 1 || length(value) != 71 || value !~ /^sha256:[0-9a-f]+$/) invalid = 1
        image = value
      }
    }
    END {
      for (key in want) if (!seen[key]) invalid = 1
      if (invalid || images != 1) exit 1
      print image
    }
  ' "$scratch/validated-status") || { expected_image=unavailable; exit 1; }
fi

stage=build-vorpruefung
# Leeres Ergebnis nötig, bevor der Lauf diesen Tag zur Bereinigung beansprucht.
existing=$(bounded 20s "${docker_env[@]}" docker image ls -q --no-trunc "$tag" 2>"$out/preflight.log")
[[ -z $existing ]]
stage=build
owns_tag=1
build_exit=0
# Derselbe Exec-Netzmodus wie beim Vorwärmen, sonst passen die Cache-Schlüssel nicht.
# Die Netzsperre liegt außerhalb der VM (keine NICs/Host-Proxys); siehe Betreiberfreigabe.
bounded 15m "${docker_env[@]}" docker build --pull=false --network=default --platform=linux/amd64 --progress=plain \
  --label "org.opencontainers.image.revision=$sha" --tag "$tag" -f "$scratch/src/image/Dockerfile" "$scratch/src" \
  2>&1 | head -c 8388608 >"$out/build.log" || build_exit=$?
[[ $build_exit == 0 && $(wc -c <"$out/build.log") -lt 8388608 ]]

stage=imagebindung
bounded 20s "${docker_env[@]}" docker image inspect --format \
  '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Os}}/{{.Architecture}} {{len .Config.Volumes}}' \
  "$tag" >"$out/image.txt" 2>"$out/inspect.log"
read -r image revision platform volumes extra <"$out/image.txt"
[[ $image =~ ^sha256:[0-9a-f]{64}$ && $revision == "$sha" && $platform == linux/amd64 && $volumes == 0 && -z $extra ]]

if [[ $mode == --build-only ]]; then
  stage=build-validiert
  result=build-only-complete
  exit 0
fi
# Nie einen Root-Container aus einem anderen als dem in Stufe 1 geprüften Image starten.
[[ $image == "$expected_image" ]]

stage=uid-test
# Bereinigte Umgebung auch für die Phase, in der das archivierte Testskript Docker aufruft.
test_started=1
test_exit=0
bounded 5m "${docker_env[@]}" bash "$scratch/src/image/zugangstrennung-pruefen.sh" "$image" "$run" \
  2>&1 | head -c 8388608 >"$out/test.tap" || test_exit=$?
[[ $test_exit == 0 && $(wc -c <"$out/test.tap") -lt 8388608 ]]
stage=tap-auswertung
# Nur den erwarteten flachen Node-TAP-Stream akzeptieren, keine Teil-/Mischprotokolle.
[[ $(tail -c 1 "$out/test.tap" | wc -l) == 1 ]]
awk '
  BEGIN {
    split("# tests 13|# suites 0|# pass 13|# fail 0|# cancelled 0|# skipped 0|# todo 0", summary, /[|]/)
    root_access = "Als root: Werkzeuge laufen als anderer Nutzer und können weder Umgebung, /proc noch Speicher des Arbeiters lesen"
    root_selfhosted = "Selfhosting als root: Zugriff auf Speicher, Umgebung und fd des API-Prozesses gesperrt"
  }
  function reject() { invalid = 1; exit 1 }
  NR == 1 { if ($0 != "TAP version 13") reject(); next }
  !plan && /^# Subtest: .+$/ {
    if (name != "" || diag || n >= 13) reject()
    name = substr($0, length("# Subtest: ") + 1)
    next
  }
  !plan && /^ok / {
    if (name == "" || $0 != ("ok " (n + 1) " - " name) || seen[name]++ ||
        tolower(name) ~ /#[[:space:]]*(skip|todo)([[:space:]]|$)/) reject()
    n++; name = ""; diag = 1
    next
  }
  diag == 1 && /^  ---$/ { diag++; next }
  diag == 2 && /^  duration_ms: [0-9]+([.][0-9]+)?$/ { diag++; next }
  diag == 3 && /^  type: \047test\047$/ { diag++; next }
  diag == 4 && /^  [.][.][.]$/ { diag = 0; next }
  !plan && $0 == "1..13" {
    if (n != 13 || name != "" || diag || !seen[root_access] || !seen[root_selfhosted]) reject()
    plan = 1
    next
  }
  plan && trailer < 7 && $0 == summary[trailer + 1] { trailer++; next }
  plan && trailer == 7 && /^# duration_ms [0-9]+([.][0-9]+)?$/ { trailer++; next }
  { reject() }
  END { if (invalid || !plan || trailer != 8) exit 1 }
' "$out/test.tap"
stage=vollstaendig
result=test-complete
