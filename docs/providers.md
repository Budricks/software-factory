# Anbieter für Agent-Läufe

Ein Agent-Lauf (Prüfung, Bau, Abnahme) wird über einen **Anbietervertrag** gestartet und ausgewertet. Der Runner kennt nur diesen Vertrag;
alles Anbieterspezifische steckt in einem Adapter in `runner/provider.ts`. Heute gibt es genau einen Anbieter: **Claude** (Claude Code im Job-Image).

Ohne jede Anbieterangabe läuft alles wie vor Einführung des Vertrags: dieselben `docker run`-Argumente, dieselben Umgebungsvariablen,
derselbe Claude-Aufruf im Container, dieselbe Auswertung. Das sichern Regressionstests in `runner/main.test.ts` ab.

Der **Verbesserungs-Lauf** (`factory-improve`) nutzt den Vertrag nicht und läuft immer mit Claude.

## Der Vertrag

| Teil | Im Code | Bedeutung |
|---|---|---|
| Kennung | `id: ProviderId` | `"claude"` (angebunden), `"openai"` (im Runner wählbar und geprüft, im Job noch nicht angebunden) |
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
Wie ein Issue einen Anbieter wählt, beschreibt der Abschnitt [Anbieterwahl je Auftrag](#anbieterwahl-je-auftrag).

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

## Anbieterwahl je Auftrag

Ohne Angabe läuft jeder Auftrag mit Claude wie bisher (kein zusätzlicher Kommentar). Wer OpenAI möchte, schreibt **vor dem ersten Lauf**
(solange das Issue den Status „Neu“ hat) eigene Zeilen in den Issue-Text oder in einen Kommentar:

```
factory-provider: openai
factory-model: gpt-6.2-sol
```

- `factory-provider`: `openai` oder `claude` (Groß-/Kleinschreibung egal). `factory-model` ist optional und nur für `openai` erlaubt;
  ohne Angabe gilt `openai.defaultModel`. Claude nutzt immer das Modell aus der Config.
- Gezählt werden nur eigene Zeilen außerhalb von Code-Blöcken. Erwähnungen im Fließtext zählen nicht.
- Nur von **berechtigten Personen**: Issue-Text nur, wenn der Issue-Autor berechtigt ist; Kommentare nur von berechtigten Personen
  (Factory-Login bzw. `allowedUsers`, wie bei Antworten). Kommentare anderer, Repo-Inhalte und Werkzeugausgaben werden nie ausgewertet.
- Mehrere Angaben sind erlaubt, solange sie gleich sind. Unterschiedliche Anbieter oder Modelle sind ein Widerspruch.

**Bestätigung und Festhalten.** Vor dem ersten Lauf schreibt die Factory einen Kommentar mit dem Marker `<!-- software-factory:provider -->`
und der maschinenlesbaren Zeile `provider=openai model=<modell>` (bzw. `provider=claude`) und speichert die Auswahl im Runner-Zustand
(`state/<repo>__<n>.json`, Feld `selection`). Quelle der Wahrheit ist der Bestätigungskommentar (nur vom Factory-Login); der Runner-Zustand wird
nach einem erfolgreichen Lauf geleert. Ab dann gilt die Auswahl für Prüfung, Bau, Abnahme und jede Wiederaufnahme (Antwort, Änderungswunsch,
Retry, Rework). Spätere Kommentare, Änderungen am Issue-Text oder Labels wechseln einen begonnenen Auftrag nicht.

**Altaufträge.** Hat ein Auftrag schon begonnen (Übernahme-Kommentar `claimed` vorhanden oder Status nicht „Neu“) und gibt es keine
festgehaltene Auswahl, läuft er mit Claude wie bisher.

**Ablehnung ohne Fallback.** Ungültige Werte, Widersprüche, unbekannte Anbieter, nicht freigegebene Modelle oder ein fehlender Zugang
(bei OpenAI: Zugangsdatei fehlt oder ist nicht lesbar) führen **vor** jedem Container-Start zu einem Fehlerkommentar
(`failed:<phase>` plus Marke `<!-- software-factory:provider:error -->`) und dem Status „Fehlgeschlagen“. Die Factory weicht nie auf Claude aus.
Angabe korrigieren (falsche Zeilen bearbeiten oder löschen) und einen Kommentar schreiben; solange noch kein Lauf begonnen hat, wird die
Auswahl dann neu ausgewertet. Eine schon festgehaltene Auswahl wird bei jedem Start erneut gegen Allowlist und Zugang geprüft.

**Im Job.** Bei OpenAI bekommt der Container `-e PROVIDER=openai`, `-e MODEL=<modell>` und das Label `sf.provider=openai`, aber keinen
Claude-Zugang. Ohne `PROVIDER` (Claude) bleiben die Argumente unverändert. `image/entrypoint.sh` lehnt unbekannte Anbieter ab und bricht bei
`openai` mit klarer Meldung ab (Exit-Code 3, Meldung in `/work/openai.err`), solange der OpenAI-Arbeiter nicht angebunden ist.

### Config

| Feld | Bedeutung |
|---|---|
| `openai.models` | Allowlist der OpenAI-Modelle, die ein Issue wählen darf. Leer oder fehlend: jede OpenAI-Auswahl wird abgelehnt. |
| `openai.defaultModel` | Modell ohne `factory-model`; muss in `openai.models` stehen. |
| `openaiKeyFile` | Zugangsdatei mit dem Schlüssel (Standard `/etc/software-factory/openai.key`). Vor dem Start wird geprüft, ob sie existiert und lesbar ist (Rechteprüfung 0600: #9). |

Im Code gibt es **keine** Modell-Voreinstellung: Ohne diese Felder bleibt OpenAI abgelehnt, bis der Betreiber sie setzt.
Vorschlag in `factory.config.example.json` (Beleg: offizielle Modellübersicht https://developers.openai.com/api/docs/models, abgerufen am 06.12.2026):
`gpt-6.2-astra` („If you're not sure where to start, use GPT-6.2 Astra, our flagship model for complex reasoning and coding.“) als Standard,
zusätzlich `gpt-6.2-sol` („Our go-to model for everyday work, from coding to powering agents at scale.“). Laut Seite unterstützen beide
Function Calling und die Responses API. Vor der Aktivierung erneut gegen die Modellübersicht prüfen.

## Einen Anbieter ergänzen

1. `ProviderId` erweitern und einen Adapter (`Provider`) in `runner/provider.ts` in `PROVIDERS` eintragen.
2. Im Job-Image einen Weg schaffen, der den Lauf startet und im Job-Ordner ein Ergebnis hinterlässt, das `readResult` lesen kann.
3. Tests: Adapter ohne Docker und ohne Netz (siehe `runner/provider.test.ts`), `dockerRunArgs` für den neuen Anbieter, Schwärzung neuer Schlüsselformate in `redact`.
