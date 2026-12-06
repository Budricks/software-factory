# Anbieter für Agent-Läufe

Ein Agent-Lauf (Prüfung, Bau, Abnahme) wird über einen **Anbietervertrag** gestartet und ausgewertet. Der Runner kennt nur diesen Vertrag;
alles Anbieterspezifische steckt in einem Adapter in `runner/provider.ts`. Heute gibt es genau einen Anbieter: **Claude** (Claude Code im Job-Image).

Ohne jede Anbieterangabe läuft alles wie vor Einführung des Vertrags: dieselben `docker run`-Argumente, dieselben Umgebungsvariablen,
derselbe Claude-Aufruf im Container, dieselbe Auswertung. Das sichern Regressionstests in `runner/main.test.ts` ab.

Der **Verbesserungs-Lauf** (`factory-improve`) nutzt den Vertrag nicht und läuft immer mit Claude.

## Der Vertrag

| Teil | Im Code | Bedeutung |
|---|---|---|
| Kennung | `id: ProviderId` | `"claude"` (angebunden), `"openai"` (vorgesehen, noch nicht angebunden) |
| Eingaben | `containerEnv(cfg, sel, env)` → `ContainerEnv` | Modell (`MODEL` im Container), Namen der Zugangs-Variablen für `-e`, zusätzliche `docker run`-Argumente, zusätzliche Werte für die Prozessumgebung des docker-Aufrufs |
| Benötigter Zugang | `requiredAccess`, `checkAccess(env)` | Welche Zugangsdaten der Anbieter braucht; Prüfung vor dem Start (`null` = in Ordnung, sonst Fehlermeldung) |
| Ergebnis | `readResult(jobDir)` → `RunResult` | Einheitliches Ergebnis aus dem Job-Ordner (siehe unten) |
| Name in Meldungen | `label` | z. B. „Claude Code wurde mit einem Fehler beendet (Exit-Code 1).“ |

Gemeinsam für alle Anbieter (nicht Teil des Adapters) bleiben: Prompt (`/work/prompt.md`), Repo/Issue/Branch/Workflow/Phase/Modus als Umgebungsvariablen,
`GH_TOKEN`, Speicher- und Prozessgrenzen, Job-Ordner `/work`, Testszenarien, Statusmeldung über `factory-report` (`status.json`) und Pflicht-Checks (`verify.json`).

### Zugangsdaten

Geheime Werte gehen **nie** in die Kommandozeile von `docker`. Der Adapter liefert nur Variablennamen (`-e NAME`); der Wert steht in der Prozessumgebung
des docker-Aufrufs (aus der Umgebung des Runners oder aus `processEnv`). So erscheinen Schlüssel weder in `ps` noch in Logs.

### Auswahl

`ProviderSelection = { provider, model? }`. Fehlt die Angabe, gilt `{ provider: "claude" }` mit dem Modell aus der Config (`model`).
Läufe eines anderen Anbieters bekommen das Container-Label `sf.provider=<id>`; fehlt es, wertet der Runner den Lauf als Claude-Lauf aus.
Ein Anbieter, der im Runner nicht angebunden ist, führt zu einem Fehler statt still auf Claude zu fallen.
Wie ein Issue einen Anbieter wählt, beschreibt der Abschnitt zur Anbieterwahl (folgt mit #6).

### Ergebnis (`RunResult`)

| Feld | Bedeutung |
|---|---|
| `isError` | Der Anbieter selbst meldet einen Fehler. Zusammen mit dem Exit-Code des Containers entscheidet das über Fehlschlag. |
| `errorKind` | Nur bei Fehler: `access`, `rate_limit`, `model`, `api`, `timeout` oder `other` |
| `resultText` | Abschlusstext des Agenten (ungeschwärzt; der Runner schwärzt vor jeder Veröffentlichung) |
| `turns`, `durationMs` | Anzahl Runden und Laufzeit laut Anbieter |
| `usage` | Tokens: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` |
| `costUsd` | Nur ein **tatsächlich gemeldeter** Betrag, nie geschätzt |
| `reportedModel` | Modell laut Anbieter |
| `errTail` | Ende der Fehlerausgabe (ungeschwärzt) |

Was ein Anbieter nicht meldet, ist `null` (unbekannt), nie `0`.

Aus dem Ergebnis schreibt der Runner wie bisher die Log-Zeile `job:finished`, die Metrikzeile in `metrics.jsonl`, die Runs-Datei unter `runs/`
und bei Fehlschlag den Fehlerkommentar im Issue.

## Claude

- **Zugang:** `CLAUDE_CODE_OAUTH_TOKEN` oder `ANTHROPIC_API_KEY` in der Umgebung des Runners. Sind beide gesetzt, bekommt der Container nur das OAuth-Token.
- **Eingaben:** `-e MODEL=<model>`, `-e CLAUDE_CODE_OAUTH_TOKEN` bzw. `-e ANTHROPIC_API_KEY`. Keine zusätzlichen Container-Argumente; der Container läuft als `pwuser`.
- **Aufruf im Container:** `image/entrypoint.sh` ruft `claude -p … --output-format stream-json` auf (unverändert).
- **Ergebnis:** letzte Zeile von `/work/claude.jsonl` (Ergebniszeile von Claude Code: `is_error`, `result`, `num_turns`, `duration_ms`,
  `total_cost_usd`, `usage`, `modelUsage`), Fehlerausgabe aus `/work/claude.err`. Ein gemeldeter Fehler hat die Fehlerart `other`.

## Einen Anbieter ergänzen

1. `ProviderId` erweitern und einen Adapter (`Provider`) in `runner/provider.ts` in `PROVIDERS` eintragen.
2. Im Job-Image einen Weg schaffen, der den Lauf startet und im Job-Ordner ein Ergebnis hinterlässt, das `readResult` lesen kann.
3. Tests: Adapter ohne Docker und ohne Netz (siehe `runner/provider.test.ts`), `dockerRunArgs` für den neuen Anbieter, Schwärzung neuer Schlüsselformate in `redact`.
