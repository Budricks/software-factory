# Stack

Die Software Factory selbst. Kein Web-Projekt: Es gibt keine App, keinen Dev-Server und keine Vorschau.

## Bestandteile

- **Runner** (`runner/`): TypeScript, läuft produktiv mit **Bun** als systemd-Dienst auf dem Server (`deploy/software-factory.service`).
  Keine npm-Abhängigkeiten, nur Bordmittel von Node/Bun. Spricht mit GitHub über die `gh`-CLI und mit Docker über die `docker`-CLI.
  - `runner/main.ts`: Hauptschleife, Phasen, Labels/Board, Container-Start und Auswertung
  - `runner/provider.ts`: Anbietervertrag (siehe [providers.md](providers.md)), Adapter für Claude und OpenAI
  - `runner/selection.ts`: Anbieterwahl je Auftrag; `runner/pause.ts`: Pause bei Budgetfehlern; `runner/usage.ts`: Verbrauch und Kostenschätzung
  - `runner/guard.ts`: Prüftore für OpenAI-Läufe; `runner/limits.ts`: Grenzen eines OpenAI-Laufs aus der Config
  - `runner/jobfile.ts`: sicheres Lesen aus Job-Ordnern (keine Symlinks, keine Pipes)
- **Job-Image** (`image/`): Docker-Image auf Basis von `mcr.microsoft.com/playwright` mit Claude Code, GitHub CLI, git, jq, Node und Chromium.
  Einstieg und Hilfsbefehle sind **Bash** (`image/entrypoint.sh`, `image/improve.sh`, `image/preview.sh`, `image/bin/factory-*`).
  - `image/openai-worker/`: OpenAI-Arbeiter (TypeScript, nur `fetch` gegen die Responses API, Werkzeuge per Function Calling),
    läuft im Job mit Node; `fake-api.ts` ist der lokale API-Nachbau für Tests.
  - `image/openai/`: Schrittfolgen je Phase für OpenAI-Läufe (statt Slash-Commands/Skills), plus Nachbau-Ende-zu-Ende-Test.
- **Playbooks und Workflows** (`playbooks/`, `workflows/`): Markdown-Anweisungen für die Agenten. Nur diese Ordner ändert der Verbesserungs-Lauf.
- **Lokale Skills** (`local-skills/`) und **Skripte** (`scripts/`, `setup.sh`): Einrichtung auf dem Rechner bzw. Server.

## Regeln für Code

- TypeScript nur „erasable“ (keine `enum`, keine Parameter-Properties, keine `namespace`), Importe mit `.ts`-Endung.
  So laufen dieselben Dateien unter Bun und unter `node` mit Type-Stripping.
- Keine neuen Abhängigkeiten. Docker und `gh` werden in Tests gefälscht (globales `Bun.spawn` im Test), nie echt aufgerufen.
- Sprache von Doku, Kommentaren und Meldungen: Deutsch.

## Prüfen

- Tests (alle Ordner aus `.factory/setup.json`): `node --experimental-strip-types --test runner/`, `… --test image/openai-worker/`,
  `… --test scripts/`, `… --test image/openai/` und `FACTORY_POCOCK_IMAGE_TEST=1 node --experimental-strip-types --test image/pocock/` im zum Pin passenden Image (Node 22.6+; ab Node 23.6 geht auch `node --test <ordner>`).
  Braucht kein GitHub, kein Docker, keine Zugangsdaten und keine Live-API, nur `git`, `jq`, `bash` und `mkfifo`
  (OpenAI läuft gegen den lokalen Nachbau). Die UID-Trennung prüft zusätzlich `image/zugangstrennung-pruefen.sh` im Image (root).
- Pflicht-Checks für `factory-verify`: `.factory/setup.json`.

### Unterstützte Testumgebung

Die vollständige Testreihe ist nur unter **Linux** zugesagt, so wie im Job-Image:

| Voraussetzung | Warum |
|---|---|
| **Bash ≥ 4.4** | `image/entrypoint.sh` nutzt leere Arrays unter `set -u` und `mapfile`. Bash 3.2 bricht mit `DROP[@]: unbound variable` ab. |
| **Testnutzer mit UID 1001** (wie `pwuser` im Image) **oder root** | Der Runner übergibt Job-Ordner per `chown` an die Container-UID (Standard 1001). Unter einer anderen UID ohne root schlägt das mit `EPERM` fehl. Dann starten die Start-, Auswahl- und Phasentests in `runner/main.test.ts` keinen Job. |
| Node ≥ 22.6 (Image: v26), `git`, `jq`, `mkfifo` | Type-Stripping, Test-Repos, Grenzen im Entrypoint, Nachbau-E2E |

Die echte UID-Trennung (`access.test.ts` „Als root …“ und `entrypoint.test.ts` mit Rechteabgabe an `pwuser`) läuft nur als
root im Image mit den Optionen eines OpenAI-Auftrags: `image/zugangstrennung-pruefen.sh`. Sonst wird sie übersprungen.
Eine lokale Testzahl ersetzt diesen Nachweis nicht.

Die Pocock-Image-Prüfung vergleicht die unveränderten Originaldateien mit `image/pocock/checksums.json` und die installierten Factory-Overlays mit dem zu prüfenden Checkout. Ohne `FACTORY_POCOCK_IMAGE_TEST=1` werden die Image-Fälle ausdrücklich übersprungen; das ist keine vollständige Abnahme. Beim Update muss das getrennte Kandidatenimage verwendet werden, nicht das noch alte Betriebsimage. Verfahren und Grenzen: [Baustein-Updates](upstream-update.md).

**MacBook (macOS):** Die Testreihe läuft dort **nicht vollständig**. Grund sind die System-Bash 3.2 und eine UID ungleich 1001
(meist 501). Erwartbar sind Fehler in den Entrypoint-, Phasen- und Nachbau-E2E-Tests (Bash) und in den Start- und
Auswahltests des Runners (`chown`). Das ist eine Grenze der Testumgebung, kein Befund am Code. Auf dem Mac deshalb im Job-Image
prüfen, ohne Netz, ohne Mounts und ohne Zugänge, als normaler Image-Nutzer:

```bash
git archive HEAD | docker run --rm -i --network none --cap-drop ALL --entrypoint bash software-factory-job:latest -c \
  'mkdir -p /tmp/src && tar -x -C /tmp/src && cd /tmp/src && node --experimental-strip-types --test runner/ image/openai-worker/ scripts/ image/openai/'
```

Erwartet: alles grün, nur der eine Root-Test übersprungen. Danach `image/zugangstrennung-pruefen.sh` für den Root-Teil.

## Stack-Packs

Keine. Die Stack-Packs unter `workflows/starter-kit/stacks/` (`nextjs`, `supabase`) gelten für dieses Repo nicht.
