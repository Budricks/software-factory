# Stack

Die Software Factory selbst. Kein Web-Projekt: Es gibt keine App, keinen Dev-Server und keine Vorschau.

## Bestandteile

- **Runner** (`runner/`): TypeScript, läuft produktiv mit **Bun** als systemd-Dienst auf dem Server (`deploy/software-factory.service`).
  Keine npm-Abhängigkeiten, nur Bordmittel von Node/Bun. Spricht mit GitHub über die `gh`-CLI und mit Docker über die `docker`-CLI.
  - `runner/main.ts`: Hauptschleife, Phasen, Labels/Board, Container-Start und Auswertung
  - `runner/provider.ts`: Anbietervertrag (siehe [providers.md](providers.md)), Claude als einzige Implementierung
  - `runner/jobfile.ts`: sicheres Lesen aus Job-Ordnern (keine Symlinks, keine Pipes)
- **Job-Image** (`image/`): Docker-Image auf Basis von `mcr.microsoft.com/playwright` mit Claude Code, GitHub CLI, git, jq, Node und Chromium.
  Einstieg und Hilfsbefehle sind **Bash** (`image/entrypoint.sh`, `image/improve.sh`, `image/preview.sh`, `image/bin/factory-*`).
- **Playbooks und Workflows** (`playbooks/`, `workflows/`): Markdown-Anweisungen für die Agenten. Nur diese Ordner ändert der Verbesserungs-Lauf.
- **Lokale Skills** (`local-skills/`) und **Skripte** (`scripts/`, `setup.sh`): Einrichtung auf dem Rechner bzw. Server.

## Regeln für Code

- TypeScript nur „erasable“ (keine `enum`, keine Parameter-Properties, keine `namespace`), Importe mit `.ts`-Endung.
  So laufen dieselben Dateien unter Bun und unter `node` mit Type-Stripping.
- Keine neuen Abhängigkeiten. Docker und `gh` werden in Tests gefälscht (globales `Bun.spawn` im Test), nie echt aufgerufen.
- Sprache von Doku, Kommentaren und Meldungen: Deutsch.

## Prüfen

- Tests: `node --experimental-strip-types --test runner/` (Node 22.6+; ab Node 23.6 geht auch `node --test runner/`).
  Braucht kein GitHub, kein Docker und keine Zugangsdaten, nur `git`, `jq`, `bash` und `mkfifo`.
- Pflicht-Checks für `factory-verify`: `.factory/setup.json`.

## Stack-Packs

Keine. Die Stack-Packs unter `workflows/starter-kit/stacks/` (`nextjs`, `supabase`) gelten für dieses Repo nicht.
