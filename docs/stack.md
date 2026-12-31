# Stack

Die Software Factory selbst. Kein Web-Projekt: Es gibt keine App, keinen Dev-Server und keine Vorschau.

## Bestandteile

- **Runner** (`runner/`): TypeScript, läuft produktiv mit **Bun** als systemd-Dienst auf dem Server (`deploy/software-factory.service`).
  Keine npm-Abhängigkeiten, nur Bordmittel von Node/Bun. Spricht mit GitHub über die `gh`-CLI und mit Docker über die `docker`-CLI.
  - `runner/main.ts`: Hauptschleife, Phasen, Labels/Board, Container-Start und Auswertung
  - `runner/provider.ts`: Anbietervertrag (siehe [providers.md](providers.md)), Adapter für Claude und OpenAI
  - `runner/selection.ts`: Anbieterwahl je Auftrag; `runner/pause.ts`: Pause bei Budgetfehlern; `runner/command.ts`: Befehlszeilen `factory-resume`/`-change`/`-retry`; `runner/usage.ts`: Verbrauch und Kostenschätzung
  - `runner/guard.ts`: Prüftore für OpenAI-Läufe; `runner/limits.ts`: Grenzen eines OpenAI-Laufs aus der Config
  - `runner/image.ts`: Job-Image je Repo: liest `.factory/Dockerfile`, prüft/ersetzt das `FROM` und baut das Projekt-Image
    auf dem Basis-Image (Build-Argument `BASE`, siehe [projekt-image.md](projekt-image.md)); Docker/GitHub kommen als `ImageIo` von außen
  - `runner/codex-review.ts`: eine Codex-Prüfung für einen PR-Kopf: `startCodexReview` kehrt sofort
    zurück und liefert `done`, `result()` für den Poll und `abort()`. Prompt: `codex-prompt.md`/`codex-prompt.ts`; Ausgabe und Urteil:
    `codex-output.ts`; Start und Abbruch samt Kindprozessen: `codex-process.ts` (braucht `ps`, auch laufend während der Prüfung). Tests nur mit Attrappe
  - `runner/codex-isolation.ts`: einziger Weg, auf dem der Runner Codex startet (`startIsolatedCodexReview`, `cleanupCodexRuns`): Zielkonto statt
    root, Wegwerf-Checkout, Sperrprobe; Version, Profil und Argumente: `codex-lock.ts`. Siehe [codex-pruefstation.md](codex-pruefstation.md)
  - `runner/codex-station.ts`: Prüfstation im Ablauf (Config, Zustand je Karte, Runden, Meldungen, laufende Prüfung); GitHub und Metrik kommen
    als `StationIo` von außen. Tests nutzen die Attrappe `runner/fixtures/codex-fake.ts`. Nachtrag und Nachbessern mit
    Befunden: `codex-fix.ts`; Rückfrage und ihre Antworten: `codex-ask.ts`; Rückweg beim Abschalten: `codex-off.ts`;
    Probe der Sperren am Studio: `scripts/codex-probe.ts`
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
- Keine neuen Abhängigkeiten. Docker und `gh` werden in Tests gefälscht, nie echt aufgerufen: in `runner/main.test.ts` über ein
  globales `Bun.spawn`, für die Image-Logik (`runner/image.ts`) über die übergebenen Aufrufe (`ImageIo`).
- Sprache von Doku, Kommentaren und Meldungen: Deutsch.

## Prüfen

- Tests (alle Ordner aus `.factory/setup.json`): `node --experimental-strip-types --test --test-timeout=120000 runner/`, `… --test image/openai-worker/`,
  `… --test scripts/`, `… --test image/openai/` (Node 22.6+; ab Node 23.6 geht auch `node --test <ordner>`).
  Braucht kein GitHub, kein Docker, keine Zugangsdaten und keine Live-API, nur `git`, `jq`, `bash`, `mkfifo` und `ps`
  (OpenAI läuft gegen den lokalen Nachbau). Die UID-Trennung prüft zusätzlich `image/zugangstrennung-pruefen.sh` im Image (root).
- Pflicht-Checks für `factory-verify`: `.factory/setup.json` und optional [Fragmente je Feature](pflichtchecks.md).

### Unterstützte Testumgebung

Die vollständige Testreihe ist nur unter **Linux** zugesagt, so wie im Job-Image:

| Voraussetzung | Warum |
|---|---|
| **Bash ≥ 4.4** | `image/entrypoint.sh` nutzt leere Arrays unter `set -u` und `mapfile`. Bash 3.2 bricht mit `DROP[@]: unbound variable` ab. |
| **Testnutzer mit UID 1001** (wie `pwuser` im Image) **oder root** | Der Runner übergibt Job-Ordner per `chown` an die Container-UID (Standard 1001). Unter einer anderen UID ohne root schlägt das mit `EPERM` fehl. Dann starten die Start-, Auswahl- und Phasentests in `runner/main.test.ts` keinen Job. |
| Node ≥ 22.6 (Image: v26), `git`, `jq`, `mkfifo` | Type-Stripping, Test-Repos, Grenzen im Entrypoint, Nachbau-E2E |
| `ps` (Linux: Paket `procps`) | Tests der Codex-Prüfung: Kindprozesse und verwaiste Läufe finden (`codex-process`, `codex-review`, `codex-isolation`) |

Die echte UID-Trennung (`access.test.ts` „Als root …“ und `entrypoint.test.ts` mit Rechteabgabe an `pwuser`) läuft nur als
root im Image mit den Optionen eines OpenAI-Auftrags: `image/zugangstrennung-pruefen.sh`. Sonst wird sie übersprungen.
Eine lokale Testzahl ersetzt diesen Nachweis nicht.

Umgekehrt werden **als root** alle Tests in `runner/codex-isolation.test.ts` und der Test zur Berichtsübergabe in `runner/codex-review.test.ts` übersprungen: Sie
brauchen einen Testnutzer ohne root. Ein grüner Lauf als root sagt deshalb nichts über die Codex-Isolation.

**MacBook (macOS):** Die Testreihe läuft dort **nicht vollständig**. Grund sind die System-Bash 3.2 und eine UID ungleich 1001
(meist 501). Erwartbar sind Fehler in den Entrypoint-, Phasen- und Nachbau-E2E-Tests (Bash) und in den Start- und
Auswahltests des Runners (`chown`). Das ist eine Grenze der Testumgebung, kein Befund am Code. Auf dem Mac deshalb im Job-Image
prüfen, ohne Netz, ohne Mounts und ohne Zugänge, als normaler Image-Nutzer:

```bash
git archive HEAD | docker run --rm -i --network none --cap-drop ALL --entrypoint bash software-factory-job:latest -c \
  'mkdir -p /tmp/src && tar -x -C /tmp/src && cd /tmp/src && node --experimental-strip-types --test --test-timeout=120000 runner/ image/openai-worker/ scripts/ image/openai/'
```

Erwartet: alles grün, nur der eine Root-Test übersprungen. Danach `image/zugangstrennung-pruefen.sh` für den Root-Teil.

## Stack-Packs

Keine. Die Stack-Packs unter `workflows/starter-kit/stacks/` (`nextjs`, `supabase`) gelten für dieses Repo nicht.
