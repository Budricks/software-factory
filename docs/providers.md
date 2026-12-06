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

## OpenAI-Arbeiter: Fehler, Wiederholungen, Pause (#8)

Code: `image/openai-worker/errors.ts` (Klassen), `image/openai-worker/worker.ts` (Wiederholungsschleife), `runner/pause.ts` (Pause/Fortsetzung).
Tests: `image/openai-worker/errors.test.ts` (gegen den Nachbau, Aufrufzähler `api.calls`), `runner/pause.test.ts`, `runner/main.test.ts`.

### Fehlerarten (`errorKind`)

| Fehlerbild | Wiederholt? | `errorKind` | `stopReason` |
|---|---|---|---|
| Schlüssel fehlt (leer auf stdin) | – (kein Aufruf) | `access` | `api_error` |
| 401 (Schlüssel ungültig/widerrufen, IP nicht freigegeben) | nein, genau 1 Aufruf | `access` | `api_error` |
| 403 (Region, Projekt, Modellfreigabe) | nein | `access` | `api_error` |
| Modell unbekannt/nicht verfügbar (`model_not_found` oder `param: "model"`, HTTP 400/404) | nein | `model` | `api_error` |
| 429 mit Budget-Code: `insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `api_key_spend_limit_exceeded`, `organization_usage_limit_exceeded` | nein | `budget` → **Auftrag pausiert** | `api_error` |
| sonstige 4xx (ungültige Anfrage) | nein | `request` | `api_error` |
| 429 Rate-Limit (`rate_limit_exceeded`, `slow_down`, …) | ja | `rate_limit` | `api_error` |
| 408, 409, 5xx (z. B. 500, 503 `server_is_overloaded`) | ja | `api` | `api_error` |
| abgebrochene Verbindung (auch mitten im Körper) | ja | `api` | `api_error` |
| beschädigte Antwort (kein JSON, keine `output`-Liste) | ja | `api` | `bad_response` |
| Netzwerk-Timeout eines Aufrufs (`requestTimeoutMs`) | ja | `timeout` | `timeout` |

Wiederholt wird höchstens `maxRetries` mal pro Schritt (Standard 4; CLI `--max-retries`), mit exponentiellem Backoff und Jitter
(`retryBaseDelayMs` 2 s, Stufe höchstens `retryMaxDelayMs` 60 s). Ein `Retry-After` des Servers (Sekunden oder HTTP-Datum) hat Vorrang.
Würde die Wartezeit das Laufzeitbudget (`maxDurationMs`) überschreiten, endet der Lauf sofort mit der Fehlerart des letzten Fehlers.
Wiederholungen zählen nicht als Schritt (`turns`), sondern im zusätzlichen Ergebnisfeld `retries`. Es gibt nie einen Wechsel auf einen anderen Anbieter.

Meldungen enthalten keine Zugangswerte: Der Arbeiter entfernt den eigenen Schlüssel und alles im Format `sk-…` aus Ergebnis und Verlauf
(auch wenn der Server ihn zurückspiegelt); der Runner schwärzt zusätzlich in `redact` (`sk-…`, `OPENAI_API_KEY=…`) vor Issue-Kommentar, Runs-Datei und Log.

### Pausierte Aufträge

- Meldet ein Lauf `errorKind: "budget"` (und hat der Runner ihn nicht selbst beendet), setzt der Runner Status **`paused`**
  (Label `factory:paused`, Board-Spalte „Pausiert“) und schreibt einen Kommentar mit Marker `<!-- software-factory:paused:<phase> -->`.
- Danach startet **nichts automatisch**: kein Anbieterwechsel, keine Wiederholung, auch gewöhnliche Kommentare lösen nichts aus.
- **Fortsetzung:** eine berechtigte Person (Factory-Login oder `allowedUsers`) schreibt einen Kommentar mit der eigenen Zeile

  ```
  factory-resume
  ```

  Die Factory protokolliert das mit einem Kommentar (Marker `<!-- software-factory:resumed:<phase> -->`: wer, wann, welche Phase) und setzt
  die pausierte Phase im Modus `retry` mit demselben Anbieter fort. Scheitert der Start danach, gilt der Protokoll-Kommentar weiter als Freigabe.

### Belege (offizielle Doku, abgerufen am 2026-12-06)

- Fehlercodes: https://developers.openai.com/api/docs/guides/error-codes – 401/403, 429-Rate-Limit („follow `Retry-After` when present, and otherwise
  use exponential backoff with jitter“), 429 `slow_down`, 429-Budget-Codes („Retrying won't restore access“), 500, 503 `server_is_overloaded`;
  `insufficient_quota` nur als mögliches `error.type` für Abrechnungsfehler.
- Rate-Limits: https://developers.openai.com/api/docs/guides/rate-limits – `Retry-After` „The minimum number of seconds to wait before retrying
  a temporary rate-limit error, when present“; „Don't retry quota, billing, or other errors that require you to take action.“
  `retry-after-ms` ist dort nicht dokumentiert und wird nicht ausgewertet.
- Responses API: https://developers.openai.com/api/reference/resources/responses/methods/create – `store` (Standard `true`);
  `include: ["reasoning.encrypted_content"]` ist ausdrücklich für zustandslose Nutzung mit `store: false` dokumentiert. Der Arbeiter nutzt beides unverändert.
- Nicht auf diesen Seiten dokumentiert, aber aus der Praxis zusätzlich erkannt: `insufficient_quota` als `error.code`, `rate_limit_exceeded`,
  `model_not_found`, `invalid_api_key`.
