#!/usr/bin/env bash
# Nur auf dem gesondert freigegebenen lokalen Linux-Prüfexecutor starten.
set -euo pipefail
umask 077
export LC_ALL=C
ulimit -c 0

if [[ $# != 3 || ! ${2:-} =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Aufruf: bash s9-pruefplatz.sh <lokales Git-Repo> <volle PR-Head-SHA> <neuer Belegordner>' >&2
  exit 2
fi
repo=$1 sha=$2
# Kein Git-Fetch, kein Checkout, keine Daten aus dem Arbeitsbaum übernehmen.
[[ $(git --no-replace-objects -C "$repo" rev-parse --verify "$sha^{commit}") == "$sha" ]]
mkdir -- "$3"
out=$(realpath -- "$3")
scratch=$(mktemp -d "$out/.s9-XXXXXXXXXXXX")
run=s9-${scratch##*-}
tag="s9-pruefplatz:$run"
result=incomplete stage=archiv
build_exit=not-run test_exit=not-run cleanup_exit=0
archive_sha256=unavailable image=unavailable revision=unavailable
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
    "image=$image" "revision=$revision" "container_label=io.software-factory.s9=$run" "image_tag=$tag" \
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

stage=build-vorpruefung
# Leeres Ergebnis nötig, bevor der Lauf diesen Tag zur Bereinigung beansprucht.
existing=$(bounded 20s "${docker_env[@]}" docker image ls -q --no-trunc "$tag" 2>"$out/preflight.log")
[[ -z $existing ]]
stage=build
owns_tag=1
build_exit=0
bounded 15m "${docker_env[@]}" docker build --pull=false --network=none --platform=linux/amd64 --progress=plain \
  --label "org.opencontainers.image.revision=$sha" --tag "$tag" -f "$scratch/src/image/Dockerfile" "$scratch/src" \
  2>&1 | head -c 8388608 >"$out/build.log" || build_exit=$?
[[ $build_exit == 0 && $(wc -c <"$out/build.log") -lt 8388608 ]]

stage=imagebindung
bounded 20s "${docker_env[@]}" docker image inspect --format \
  '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Os}}/{{.Architecture}} {{len .Config.Volumes}}' \
  "$tag" >"$out/image.txt" 2>"$out/inspect.log"
read -r image revision platform volumes extra <"$out/image.txt"
[[ $image =~ ^sha256:[0-9a-f]{64}$ && $revision == "$sha" && $platform == linux/amd64 && $volumes == 0 && -z $extra ]]

stage=uid-test
# Bereinigte Umgebung auch für die Phase, in der das archivierte Testskript Docker aufruft.
test_started=1
test_exit=0
bounded 5m "${docker_env[@]}" bash "$scratch/src/image/zugangstrennung-pruefen.sh" "$image" "$run" \
  2>&1 | head -c 8388608 >"$out/test.tap" || test_exit=$?
[[ $test_exit == 0 && $(wc -c <"$out/test.tap") -lt 8388608 ]]
stage=tap-auswertung
for count in 'tests 13' 'pass 13' 'fail 0' 'cancelled 0' 'skipped 0' 'todo 0'; do
  [[ $(grep -Fxc "# $count" "$out/test.tap") == 1 ]]
done
if grep -Eiq '^(not ok [0-9]+|ok [0-9]+ .*#[[:space:]]*(SKIP|TODO))' "$out/test.tap"; then exit 1; fi
grep -Eq '^ok [0-9]+ - Als root: Werkzeuge laufen als anderer Nutzer' "$out/test.tap"
grep -Eq '^ok [0-9]+ - Selfhosting als root: Zugriff auf Speicher, Umgebung und fd des API-Prozesses gesperrt$' "$out/test.tap"
stage=vollstaendig
result=test-complete
