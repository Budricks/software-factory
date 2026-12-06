# Factory-Image für dieses Projekt: Node 22 laut .nvmrc (das Basis-Image bringt Node 26 mit)
# und das Python-Paket cryptography für die EBICS-Tests.
# PostgreSQL 16 für die Wegwerf-Datenbank je Lauf (ADR 0002, gestartet von .factory/wegwerf-db.sh).
FROM sf-job-base:03f0706ab5a3ad4f8c4fba45d6f779e5a7951ce6fe46d309d6006acfd6d3dda2
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-cryptography xz-utils postgresql-16 postgresql-client-16 \
 && rm -rf /var/lib/apt/lists/* \
 && ARCH="$(dpkg --print-architecture | sed 's/amd64/x64/')" \
 && BASE=https://nodejs.org/dist/latest-v22.x \
 && FILE="$(curl -fsSL "$BASE/SHASUMS256.txt" | grep -oE "node-v22\.[0-9.]+-linux-${ARCH}\.tar\.xz" | head -1)" \
 && curl -fsSLO "$BASE/$FILE" \
 && curl -fsSL "$BASE/SHASUMS256.txt" | grep " $FILE\$" | sha256sum -c - \
 && tar -xJf "$FILE" -C /usr/local --strip-components=1 \
 && rm "$FILE" \
 && hash -r && node -v | grep -q '^v22\.'
# Claude Code bricht Hintergrund-Agenten sonst 10 Minuten nach der letzten Antwort ab
# (/implement-spec arbeitet mit Sub-Agenten; Abbruch am 27.11.2026 bei #105). Das Zeitlimit des Laufs setzt der Runner.
ENV CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0
USER pwuser
