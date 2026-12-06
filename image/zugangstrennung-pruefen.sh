#!/usr/bin/env bash
# Manuelle Prüfung der Zugangstrennung (#9) im echten Job-Image, als root mit denselben Container-Optionen wie ein OpenAI-Auftrag.
# In der normalen Testumgebung (ohne root) werden die UID-Tests übersprungen; hier laufen sie.
# Keine echten Schlüssel, kein Netz nach außen: Die Tests nutzen einen synthetischen Schlüssel und den lokalen API-Nachbau.
#
#   image/zugangstrennung-pruefen.sh [image]      (Standard: software-factory-job:latest)
#
# Erwartet: alle Tests grün, keiner übersprungen. Insbesondere
#   - access.test.ts „Als root: Werkzeuge laufen als anderer Nutzer …“ (Werkzeug als pwuser, kein Zugriff auf /proc/<pid>/mem
#     oder environ des Arbeiters, Schlüssel in keiner Umgebung, Kommandozeile oder Datei),
#   - entrypoint.test.ts (ganzer OpenAI-Lauf über image/entrypoint.sh mit Rechteabgabe an pwuser).
set -euo pipefail
IMAGE="${1:-software-factory-job:latest}"
# Optionaler Laufname des separaten Executors: eindeutige Zuordnung bei Abbruch.
RUN=()
if [[ $# == 2 ]]; then
  [[ $2 =~ ^s9-[a-zA-Z0-9]+$ && $IMAGE =~ ^sha256:[0-9a-f]{64}$ ]]
  RUN=(--name "$2" --label "io.software-factory.s9=$2" --log-driver=none)
elif (( $# > 2 )); then
  exit 2
fi
# Das Image muss lokal aus dem zu prüfenden Commit gebaut sein; nie automatisch ein Image laden.
# Der Selfhosting-Entrypoint-Test benutzt zwei verschiedene synthetische Marker und prüft /proc am tatsächlichen API-PID.
exec docker run --rm --pull=never --network none --user 0:0 --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL --security-opt no-new-privileges \
  "${RUN[@]}" --workdir /tmp --entrypoint node "$IMAGE" --experimental-strip-types --no-warnings --test --test-reporter=tap \
  /factory/openai-worker/access.test.ts /factory/openai-worker/entrypoint.test.ts
