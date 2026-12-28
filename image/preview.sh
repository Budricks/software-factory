#!/usr/bin/env bash
# Startet die App eines PR-Branches als Vorschau (Port 3000 im Container).
# Der Runner holt den Quellcode vorher nach /app. Dieser Container bekommt keine Zugangsdaten:
# Installationsskripte und App-Code können weder GitHub noch Claude erreichen.
set -euo pipefail
PREVIEW_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
cd "${PREVIEW_APP_DIR:-/app}" # PREVIEW_APP_DIR nur für Tests
SETUP=$(node "$PREVIEW_DIR/setup-config.mjs")
SETUP_DATEI=(.factory/setup.json)
[ -z "$SETUP" ] || SETUP_DATEI=()

# Ausdrücklich leerer Wert oder false heißt „keine Vorschau“, nicht npm-Standard. Im Altpfad zählt ungültiges JSON wie ein fehlender Schlüssel.
OFF=$(jq -r 'if type == "object" and has("preview") and (.preview == "" or .preview == false) then "ja" else empty end' \
  "${SETUP_DATEI[@]}" 2>/dev/null <<<"$SETUP" || true)
if [ "$OFF" = "ja" ]; then
  echo "[preview] Für dieses Projekt ist keine Vorschau vorgesehen (preview in .factory/setup.json)."
  exit 0
fi

INSTALL=$(jq -r '.install // empty' "${SETUP_DATEI[@]}" 2>/dev/null <<<"$SETUP" || true)
PREVIEW=$(jq -r '.preview // empty' "${SETUP_DATEI[@]}" 2>/dev/null <<<"$SETUP" || true)
INSTALL="${INSTALL:-npm ci}"
PREVIEW="${PREVIEW:-npm run build && npm run start -- -p \$PORT -H 0.0.0.0}"
export PORT=3000

# Phasenmarke für den Runner (nur „install“ oder „start“, keine Ausgaben). Fehlt das Verzeichnis, entfällt sie.
STATUS_DIR="${PREVIEW_STATUS_DIR:-/factory-status}" # PREVIEW_STATUS_DIR nur für Tests
phase() { if [ -d "$STATUS_DIR" ] && [ -w "$STATUS_DIR" ]; then echo "$1" > "$STATUS_DIR/phase" || true; fi; }

echo "[preview] Installation: $INSTALL"
phase install
bash -lc "$INSTALL"
echo "[preview] Start: $PREVIEW"
phase start
exec bash -lc "$PREVIEW"
