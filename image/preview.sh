#!/usr/bin/env bash
# Startet die App eines PR-Branches als Vorschau (Port 3000 im Container).
# Der Runner holt den Quellcode vorher nach /app. Dieser Container bekommt keine Zugangsdaten:
# Installationsskripte und App-Code können weder GitHub noch Claude erreichen.
set -euo pipefail
PREVIEW_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
cd "${PREVIEW_APP_DIR:-/app}" # PREVIEW_APP_DIR nur für Tests
SETUP=$(node "$PREVIEW_DIR/setup-config.mjs")
setup_wert() {
  if [ -n "$SETUP" ]; then
    if ! jq -r "$1" 2>/dev/null <<<"$SETUP"; then
      echo '[preview] Zusammengesetztes Setup konnte mit jq nicht gelesen werden.' >&2
      return 2
    fi
  else
    # Nur im Altpfad zählt ungültiges JSON wie ein fehlender Schlüssel.
    jq -r "$1" .factory/setup.json 2>/dev/null <<<"$SETUP" || true
  fi
}

# Ausdrücklich leerer Wert oder false heißt „keine Vorschau“, nicht npm-Standard.
OFF=$(setup_wert 'if type == "object" and has("preview") and (.preview == "" or .preview == false) then "ja" else empty end')
if [ "$OFF" = "ja" ]; then
  echo "[preview] Für dieses Projekt ist keine Vorschau vorgesehen (preview in .factory/setup.json)."
  exit 0
fi

INSTALL=$(setup_wert '.install // empty')
PREVIEW=$(setup_wert '.preview // empty')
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
