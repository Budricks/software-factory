# Anbieter für Agent-Läufe

Ein Agent-Lauf (Prüfung, Bau, Abnahme) wird über einen **Anbietervertrag** gestartet und ausgewertet. Der Runner kennt nur diesen Vertrag;
alles Anbieterspezifische steckt in einem Adapter in `runner/provider.ts`. Heute gibt es genau einen Anbieter: **Claude** (Claude Code im Job-Image).

Ohne jede Anbieterangabe läuft alles wie vor Einführung des Vertrags: dieselben `docker run`-Argumente, dieselben Umgebungsvariablen,
derselbe Claude-Aufruf im Container, dieselbe Auswertung. Das sichern Regressionstests in `runner/main.test.ts` ab.

Der **Verbesserungs-Lauf** (`factory-improve`) nutzt den Vertrag nicht und läuft immer mit Claude.

## Der Vertrag

| Teil | Im Code | Bedeutung |
|---|---|---|
| Kennung | `id: ProviderId` | `"claude"` (angebunden), `"openai"` (OpenAI-Arbeiter im Job-Image, siehe [Zugangstrennung](#zugangstrennung-und-restrisiken)) |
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
| `errorKind` | Nur bei Fehler: `access`, `budget`, `limit`, `model`, `request`, `rate_limit`, `api`, `timeout` oder `other`; `budget` und `limit` können einen Kaskadenwechsel auslösen. |
| `resultText` | Abschlusstext des Agenten (ungeschwärzt; der Runner schwärzt vor jeder Veröffentlichung) |
| `turns`, `durationMs` | Schrittzahl (Runden) und CLI-Dauer laut Anbieter, nicht die Wanduhr; bei Claude Summen über alle Runden (siehe [Dauer und Schrittzahl](#dauer-und-schrittzahl)) |
| `cliComplete` | `false`: `turns` bzw. `durationMs` sind nur eine Untergrenze oder unbekannt. Fehlt: vollständig, sofern bekannt |
| `usage` | Tokens, normalisiert (siehe [Verbrauchsausweis](#verbrauchsausweis)) |
| `costUsd` | Nur ein **tatsächlich gemeldeter** Betrag, nie geschätzt |
| `reportedModel` | Modell laut Anbieter |
| `errTail` | Ende der Fehlerausgabe (ungeschwärzt) |

Was ein Anbieter nicht meldet, ist `null` (unbekannt), nie `0`.

Der OpenAI-Adapter liest `/work/openai-result.json` des Arbeiters (`image/openai-worker/`); fehlt sie oder ist sie kaputt, ist alles
unbekannt und nur `/work/openai.err` bleibt als Fehlerausgabe. `costUsd` ist bei OpenAI immer `null` (die Responses API meldet keine Kosten).

Aus dem Ergebnis schreibt der Runner wie bisher die Log-Zeile `job:finished`, die Metrikzeile in `metrics.jsonl`, die Runs-Datei unter `runs/`
und bei Fehlschlag den Fehlerkommentar im Issue.

## Claude

- **Zugang:** `CLAUDE_CODE_OAUTH_TOKEN` oder `ANTHROPIC_API_KEY` in der Umgebung des Runners. Sind beide gesetzt, bekommt der Container nur das OAuth-Token.
- **Eingaben:** `-e MODEL=<model>`, `-e CLAUDE_CODE_OAUTH_TOKEN` bzw. `-e ANTHROPIC_API_KEY`. Keine zusätzlichen Container-Argumente; der Container läuft als `pwuser`.
- **Aufruf im Container:** `image/entrypoint.sh` ruft `claude -p … --output-format stream-json` auf. Danach summiert
  eine zusätzliche Ergebniszeile (Gesamtzeile `factory-total`) den Verbrauch der Schritte und übernimmt ihre gemeldeten Fehler
  (`errors[]`): im Pocock-Bau über alle Bau-Schritte, bei Einzelaufrufen (Prüfung, Abnahme, Bau anderer Workflows) über den einen
  Schritt `aufruf`.
- **Ergebnis:** letzte Zeile von `/work/claude.jsonl` (Ergebniszeile von Claude Code: `is_error`, `result`, `num_turns`, `duration_ms`,
  `total_cost_usd`, `usage`, `modelUsage`), Fehlerausgabe aus `/work/claude.err`. Ohne Kaskade hat ein gemeldeter Fehler wie bisher die Fehlerart `other`.
- **Protokoll je Lauf** (`runner/protocol.ts`): Nach jedem Claude-Lauf legt der Runner eine Kopie von `/work/claude.jsonl` neben dem
  Laufbericht ab: `runs/<Laufbericht-Name>.protokoll.jsonl`. Jeder Lauf bekommt eine eigene Datei, eine vorhandene wird nie überschrieben.
  - Rechte 0600. Vor dem Schreiben geschwärzt (Ersatz `[Zugangsdaten entfernt]`) werden:
    - alle Zugangswerte, die der Runner kennt (GitHub-Token aus `gh auth token` und `GH_TOKEN`/`GITHUB_TOKEN`,
      `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, Inhalt von `openaiKeyFile`, Dateien der Zugangs-Kaskade),
      roh, JSON-maskiert und `\u`-maskiert. Werte unter 8 Zeichen gelten nicht als Zugangswert;
    - Anbieterformate: Anthropic (`sk-ant-…`), OpenAI (`sk-…`, `sk-proj-…`), GitHub (`ghp_…`/`gho_…`/`ghu_…`/`ghs_…`/`ghr_…`,
      `github_pat_…`), Stripe (`sk_live_…`, `sk_test_…`, `rk_live_…`, `rk_test_…`), AWS-Zugangsschlüssel (`AKIA…`/`ASIA…`),
      Slack-Token (`xoxa-`/`xoxb-`/`xoxp-`/`xoxr-`/`xoxs-…`) und Slack-Webhook-URLs (`https://hooks.slack.com/services/…`),
      Google-API-Schlüssel (`AIza…`);
    - JWT (drei base64url-Teile `xxx.yyy.zzz`, der erste beginnt mit `eyJ`) und `Bearer …`/`token …` (ab 16 Zeichen);
    - PEM-Blöcke privater Schlüssel (`-----BEGIN … PRIVATE KEY-----` bis `-----END … PRIVATE KEY-----`, auch mit `\n`-Maskierung
      in JSON; fehlt die END-Zeile, bis zum Ende des Schlüsselinhalts; der Inhalt umfasst Base64, Leerraum und Kopffelder wie
      `Proc-Type: 4,ENCRYPTED`);
    - der Passwortteil in URLs: `postgres://user:[Zugangsdaten entfernt]@host`, auch ohne Benutzer
      (`redis://:[Zugangsdaten entfernt]@host`), Benutzer und Host bleiben lesbar;
    - Werte hinter Schlüsselnamen, die `PASS`, `SECRET`, `TOKEN`, `KEY` oder `CREDENTIAL` enthalten (Groß-/Kleinschreibung egal),
      in `=`-, `:`- und JSON-Form (`PASSWORD=…`, `GH_TOKEN: …`, `"client_secret": "…"`, `aws_secret_access_key = …`), auch innerhalb
      JSON-maskierter Zeichenketten einer Protokollzeile. Der Wert muss mindestens 6 Zeichen haben und in derselben Zeile stehen.
      In Anführungszeichen darf er Leerzeichen und Tabs enthalten (`PASSWORD="my secret phrase"`, `DB_PASSWORD='Fake Pw 123'`),
      wenn der Schlüsselname auf das Stichwort endet (`DB_PASSWORD`, `apiKey`, `passphrase`; nicht `tokenMessage`, `passwordHint`)
      und der Wert nicht mit Leerraum beginnt oder endet. Hinweistexte hinter solchen Namen (`password: "Please enter a password"`)
      werden dadurch ebenfalls geschwärzt.
      Nicht geschwärzt werden Variablenbezüge (`$GH_TOKEN`, `${…}`, `%…%`, `process.env.…`), Versionsangaben (`^4.0.0`), Pfade
      (`/…`, `./…`, `~/…`), URLs als Wert und in Quelltext-Schreibweise (`token = getToken()`, `token: string`, `apiKey = config.apiKey`)
      reine Bezeichner. `NAME=Wert` ohne Leerzeichen (Umgebungsvariable) wird immer geschwärzt. Nicht geschwärzt werden reine Zahlen
      sowie `true`/`false`/`null` ohne Anführungszeichen (`"output_tokens":654321`, `max_tokens: 4096000`): Sonst wären
      Ergebniszeilen mit `usage`/`modelUsage` kein gültiges JSON mehr und die Verbrauchszahlen verloren. Ausnahme: Steht der
      Schlüssel ohne Anführungszeichen und enthält `PASS`, `SECRET` oder `CREDENTIAL` (`PASSWORD=12345678`, `db_pass: 98765432`),
      wird auch eine Zahl geschwärzt.
    - Die Muster sind linear (Schlüsselname höchstens 64 Zeichen vor und nach dem Stichwort, PEM-Kopf begrenzt, PEM-Inhalt ohne
      Rückschritt): auch Megabyte-lange Läufe wie `tokentoken…` ohne Trenner dauern nur Millisekunden.
    - Ersetzt wird nur innerhalb von Zeichenketten-Inhalten: Jede JSON-Zeile bleibt gültiges JSON.
    - Harmlose Inhalte bleiben stehen: Quellcode (`KEY_FIELDS`, `passwordInput`), Dateipfade, 40-stellige Commit-SHAs, URLs ohne
      Passwort, `package.json`-Inhalte (`keywords`, `js-tokens`), Schlüsselnamen ohne Wert.
    - Dieselben Muster (ohne die bekannten Werte und ohne `Bearer`) schwärzt auch `redact` für öffentliche Texte (Issue-Kommentare,
      Log): `redactPatterns` in `runner/protocol.ts`.
  - **Restrisiko** (wird nicht erkannt): freie Passwörter oder Schlüssel ohne Schlüsselnamen und ohne bekanntes Format (z. B. ein
    Passwort allein im Fließtext), unbekannte oder neue Anbieterformate, Werte unter 6 Zeichen hinter Schlüsselnamen, Werte nur aus
    Buchstaben in Quelltext-Schreibweise (`password: geheimwort`), rein numerische Werte ohne Anführungszeichen hinter JSON-Schlüsseln (`"password": 12345678`) oder hinter Schlüsselnamen nur
    mit `TOKEN`/`KEY` (`PIN_KEY=12345678`),
    Schlüsselnamen über 64 Zeichen vor oder nach dem Stichwort, mehrzeilige Werte (außer PEM), Werte mit Leerzeichen ohne
    Anführungszeichen (`PASSWORD=my secret phrase`: höchstens das erste Wort, ab 6 Zeichen), Werte in Anführungszeichen mit
    eingebettetem Anführungszeichen oder Backslash (außer `\t`), Werte mit Leerzeichen hinter Namen, die nicht auf das Stichwort
    enden (`passwordHint: "…"`) oder in Quelltext direkt vor weiterem Code (`"a b c"+x`), Passwörter mit unkodiertem `@` in URLs (`postgres://user:p@ss@host`, ungültige URL:
    der Teil hinter dem ersten `@` bleibt stehen), Zugangsdaten in Schlüsselnamen
    ohne `PASS`/`SECRET`/`TOKEN`/`KEY`/`CREDENTIAL` (z. B. `DB_PWD=…`, `auth=…`) und kodierte oder zerlegte Werte (base64, hex).
    Die Kopie ist deshalb zusätzlich nur für root lesbar (0600) und begrenzt aufbewahrt.
  - Begrenzt über `protocolRetention` in der Config: `maxCount` (Vorgabe 200 Kopien) und `maxAgeDays` (Vorgabe 30 Tage), beide gelten
    zusammen. Fehlt ein Wert oder ist er keine positive Zahl, gilt die Vorgabe. Beim Ablegen einer neuen Kopie werden die ältesten bzw.
    zu alten Kopien entfernt, nur Dateien `*.protokoll.jsonl`; Laufberichte und andere Dateien bleiben unberührt.
  - Größer als 50 MB: Nur das Ende wird aufbewahrt (ab der ersten vollständigen Zeile).
  - Keine Kopie gibt es bei OpenAI-Läufen, ohne `claude.jsonl` und bei gescheiterten Kaskadenläufen (deren Fehlertexte bleiben wie bisher
    nur im Job). Schlägt das Ablegen fehl, steht `protocol:error` im Log; die Auswertung des Laufs läuft unverändert weiter.

## Zugangs-Kaskade

`access.cascade` aktiviert die Kaskade für Prüfung, Bau und Abnahme. Der Runner durchsucht die Liste in der konfigurierten Reihenfolge:
API-Zugänge zuerst, Claude-Abo zuletzt. Eine ausdrückliche `factory-provider:`-Wahl zieht beim ersten Start den ersten Eintrag dieses
Anbieters vor (der Anbieter muss in der Liste stehen). Ist dieser Zugang erschöpft, gilt auch für diesen Auftrag die normale Reihenfolge.
Der tatsächlich gestartete Zugang bleibt in den Folgephasen aktiv, solange er verfügbar ist.

Beispiel für `factory.config.json` bzw. die vom Runner unter `FACTORY_CONFIG` gelesene Datei (nur Pfade, keine Werte):

```json
{
  "access": {
    "stateFile": "/var/lib/software-factory/state/access.jsonl",
    "cascade": [
      { "id": "anthropic-key-1", "provider": "claude", "keyFile": "/etc/software-factory/anthropic-1.key" },
      { "id": "anthropic-key-2", "provider": "claude", "keyFile": "/etc/software-factory/anthropic-2.key" },
      { "id": "openai", "provider": "openai", "keyFile": "/etc/software-factory/openai.key" },
      { "id": "claude-oauth", "provider": "claude", "oauthTokenFile": "/etc/software-factory/claude.token" }
    ]
  }
}
```

Jede ID muss eindeutig und dauerhaft demselben Zugang zugeordnet sein. Jeder Eintrag hat genau eine eigene reguläre Datei
(kein Symlink) mit Modus `0600` und lesbar für den Runner. Nur der Eigentümer trägt den Zugangswert in deren erste Zeile ein.
Für OpenAI bleiben `openai.defaultModel` und `openai.models` nötig. Für Kaskadenläufe werden weder der alte Claude-Umgebungszugang
noch `openaiKeyFile` zur Auswahl herangezogen. Andere Anmelde-, Datei-, Modell- und gewöhnliche Rate-Limit-Fehler lösen keinen Wechsel aus.

Ein Guthaben- (`budget`) oder Nutzungslimitfehler (`limit`) markiert den verwendeten Zugang für alle Aufträge. Eine Limitmarke gilt
bis zum gemeldeten Reset, sonst 24 Stunden ab dem fehlgeschlagenen Lauf. Budgetmarken bleiben bis zum manuellen Löschen aktiv.
`access.stateFile` ist optional (Standard: `state/access.jsonl` unter `dataDir`). Die Datei ist ein Journal ohne Zugangswerte:
Markieren und Löschen werden angehängt. Sie gehört in einen nur für die Factory-Verwaltung beschreibbaren Ordner auf dem Runner-Host.

Die Factory startet dieselbe Phase erneut, schreibt den Wechsel mit Grund und Zugang-IDs unter `<!-- software-factory:access -->`
und setzt kein `factory:failed`. Bereits markierte Zugänge werden im Kommentar als übersprungen aufgeführt, nicht als Fehlversuch.
Sind alle Zugänge erschöpft, pausiert der Auftrag. Nach Reset bzw. Aufladen und Löschen der Budgetmarke mit `factory-resume` fortsetzen.
Der neue Container arbeitet vom bereits gepushten Stand des Issue-Branches; ungesicherte Arbeit im alten Container wird nicht übernommen.
Claude-Ausgaben werden bei Kaskadenläufen vor dem Schreiben der Job-Dateien um den verwendeten Zugangswert bereinigt. Der Runner
übernimmt bei fehlgeschlagenen Kaskadenläufen keine Anbietertexte in Fehlerkommentare oder Laufarchive.

Betriebsbefehle und Probe: [OpenAI-Betrieb – Zugangs-Kaskade](openai-betrieb.md#zugangs-kaskade).
**Rückweg:** `access.cascade` entfernen und die geänderte Runner-Konfiguration aktivieren. Dann gelten wieder die bisherige Anbieterwahl
und die bisherigen Zugänge; das Journal wird nicht mehr ausgewertet. Änderungen an der Kaskade möglichst ohne laufende Aufträge aktivieren:
Ein noch mit Altzugang gestarteter Container wird keinem Kaskadeneintrag nachträglich zugeordnet.

## Anbieterwahl je Auftrag

Der folgende Abschnitt beschreibt die feste Anbieterwahl ohne `access.cascade`. Mit Kaskade gilt die Ausnahme bei Erschöpfung wie oben beschrieben.

Ohne Angabe läuft jeder Auftrag mit Claude wie bisher (kein zusätzlicher Kommentar). Wer OpenAI möchte, schreibt **vor dem ersten Lauf**
(solange das Issue den Status „Neu“ hat) eigene Zeilen in den Issue-Text oder in einen Kommentar:

```
factory-provider: openai
factory-model: gpt-6.2-sol
```

- `factory-provider`: `openai` oder `claude` (Groß-/Kleinschreibung egal). `factory-model` ist optional und nur für `openai` erlaubt;
  ohne Angabe gilt `openai.defaultModel`. Claude nutzt das Modell, das beim ersten Lauf in der Config steht (`model`), und behält es.
- Gezählt werden nur eigene Zeilen außerhalb von Code-Blöcken. Erwähnungen im Fließtext zählen nicht.
- Nur von **berechtigten Personen**: Issue-Text nur, wenn der Issue-Autor berechtigt ist; Kommentare nur von berechtigten Personen
  (Factory-Login bzw. `allowedUsers`, wie bei Antworten). Kommentare anderer, Repo-Inhalte und Werkzeugausgaben werden nie ausgewertet.
- Mehrere Angaben sind erlaubt, solange sie gleich sind. Unterschiedliche Anbieter oder Modelle sind ein Widerspruch.

**Bestätigung und Festhalten.** Vor dem ersten Lauf schreibt die Factory einen Kommentar mit dem Marker `<!-- software-factory:provider -->`
und der maschinenlesbaren Zeile `provider=openai model=<modell>` (bzw. `provider=claude model=<config-modell>`). Beim Start hält der Runner
**Anbieter und Modell** außerdem in einer eigenen Datei fest (`state/<repo>__<n>.provider.json`). Das gilt auch für neue Aufträge ohne
Angabe: Sie laufen mit Claude, und das Modell aus `model` wird beim ersten Lauf festgehalten (ohne Kommentar, wie bisher). Ändert sich
`model` in der Config später, laufen begonnene Aufträge weiter mit ihrem festgehaltenen Modell; erst neue Aufträge bekommen das neue.
Die Datei liegt nur beim Runner (`dataDir/state`) und wird nie in einen Job-Container gemountet; der Job kann sie also nicht ändern.
Diese Datei wird beim Zurücksetzen des Runner-Zustands (erfolgreicher Lauf, verlorener Job) nicht gelöscht, sondern erst beim Abschluss
(„Fertig“). Ab dann gilt die Auswahl für Prüfung, Bau, Abnahme und jede Wiederaufnahme (Antwort, Änderungswunsch,
Retry, Rework). Spätere Kommentare, Änderungen am Issue-Text, Labels oder eine geänderte Config wechseln weder Anbieter noch Modell
eines begonnenen Auftrags.

**Fälschungsschutz.** Der Job arbeitet mit dem GitHub-Token des Factory-Logins und könnte selbst einen Kommentar mit dem
Bestätigungsmarker posten. Deshalb gilt: (1) Die festgehaltene Datei gewinnt gegen jeden Kommentar. (2) Fehlt sie (z. B. neuer Runner-Host),
zählt ein Bestätigungskommentar nur, wenn er **vor dem ersten Lauf** liegt (ein Claude-Modell darin nur, wenn es dem Config-Modell
entspricht; sonst gilt Claude ohne festes Modell wie bei Altaufträgen), also vor dem ersten sonstigen Factory-Statuskommentar
(`claimed`, Rückfrage, Fehler …; eine abgelehnte Anbieterwahl zählt nicht als Lauf). Spätere Bestätigungen werden ignoriert.

**Altaufträge.** Hat ein Auftrag schon begonnen (Übernahme-Kommentar `claimed` vorhanden oder Status nicht „Neu“) und gibt es weder
festgehaltene Auswahl noch eine Bestätigung vor dem ersten Lauf, läuft er mit Claude wie bisher. Er wird als `{ provider: "claude" }`
**ohne** Modell festgehalten und nutzt weiter das jeweilige Config-Modell, genau wie vor dieser Änderung (kein Umstellen von Altaufträgen).
Dasselbe gilt für eine schon vorhandene Datei `{ "provider": "claude" }` ohne Modell.

**Ablehnung ohne Fallback.** Ungültige Werte, Widersprüche, unbekannte Anbieter, nicht freigegebene Modelle oder ein fehlender Zugang
(bei OpenAI: Zugangsdatei fehlt, ist nicht lesbar, leer, ein Symlink oder hat Rechte offener als 0600) führen **vor** jedem Container-Start zu einem Fehlerkommentar
(`failed:<phase>` plus Marke `<!-- software-factory:provider:error -->`) und dem Status „Fehlgeschlagen“. Die Factory weicht nie auf Claude aus.
Angabe korrigieren (falsche Zeilen bearbeiten oder löschen) und einen Kommentar mit der eigenen Zeile `factory-retry` schreiben; solange noch kein Lauf begonnen hat, wird die
Auswahl dann neu ausgewertet. Eine schon festgehaltene Auswahl wird bei jedem Start erneut gegen Allowlist und Zugang geprüft.

**Im Job.** Bei OpenAI bekommt der Container `-e PROVIDER=openai`, `-e MODEL=<modell>`, `-e OPENAI_API_KEY` (nur der Name) und das
Label `sf.provider=openai`, aber keinen Claude-Zugang. Ohne `PROVIDER` (Claude) bleiben die Argumente unverändert. `image/entrypoint.sh`
lehnt unbekannte Anbieter ab (Exit-Code 3) und startet bei `openai` den OpenAI-Arbeiter mit Zugangstrennung (nächster Abschnitt).

### Config

| Feld | Bedeutung |
|---|---|
| `openai.models` | Allowlist der OpenAI-Modelle, die ein Issue wählen darf. Leer oder fehlend: jede OpenAI-Auswahl wird abgelehnt. |
| `openai.defaultModel` | Modell ohne `factory-model`; muss in `openai.models` stehen. |
| `openaiKeyFile` | Zugangsdatei mit dem Schlüssel (Standard `/etc/software-factory/openai.key`). Rechte `0600` (oder enger, empfohlen Eigentümer root), normale Datei, kein Symlink. Inhalt: der Schlüssel in der ersten Zeile. |

Im Code gibt es **keine** Modell-Voreinstellung: Ohne diese Felder bleibt OpenAI abgelehnt, bis der Betreiber sie setzt.
Vorschlag in `factory.config.example.json` (Beleg: offizielle Modellübersicht https://developers.openai.com/api/docs/models, abgerufen am 06.12.2026):
`gpt-6.2-astra` („If you're not sure where to start, use GPT-6.2 Astra, our flagship model for complex reasoning and coding.“) als Standard,
zusätzlich `gpt-6.2-sol` („Our go-to model for everyday work, from coding to powering agents at scale.“). Laut Seite unterstützen beide
Function Calling und die Responses API. Vor der Aktivierung erneut gegen die Modellübersicht prüfen.

## Zugangstrennung und Restrisiken

Ziel: Zugangswerte bleiben **technisch** getrennt, nicht per Prompt-Zusage. Ein Claude-Auftrag bekommt nur den Claude-Zugang, ein
OpenAI-Auftrag nur den OpenAI-Schlüssel (Tests: `runner/main.test.ts`, `runner/provider.test.ts`). Innerhalb des OpenAI-Laufs erreicht der
Schlüssel nur den Prozess, der die API aufruft – nicht die Werkzeuge (Tests, Shell, Skripte aus dem Zielrepo), die das Modell startet.

**Gewählte Trennung: getrennte Nutzer im Job-Container.**

1. **Host.** Der Betreiber legt den Schlüssel in die Zugangsdatei (`openaiKeyFile`, Rechte 0600). Der Runner liest sie vor jedem Start
   (`readOpenaiKey` in `runner/provider.ts`) und lehnt ab, wenn sie fehlt, leer ist, ein Symlink oder keine normale Datei ist oder ihre Rechte
   offener als 0600 sind – mit Fehlerkommentar, ohne Container-Start. Der Wert geht nur in die Prozessumgebung des `docker`-Aufrufs
   (`-e OPENAI_API_KEY` ohne Wert), nie in eine Kommandozeile.
2. **Container-Optionen** (nur OpenAI): `--user 0:0 --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL --security-opt no-new-privileges`.
   - `SETUID`/`SETGID`: Wechsel zu `pwuser` (`setpriv`, `seteuid` im Arbeiter).
   - `KILL`: Der Arbeiter (root) beendet bei Zeitüberschreitung die Prozessgruppe eines Werkzeugs, das als `pwuser` läuft; ohne `KILL`
     verweigert der Kernel Signale an eine fremde UID.
   - Bewusst **nicht**: `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `DAC_READ_SEARCH`. Alles, was in `/work` schreibt, läuft als `pwuser`
     (Vorbereitung, Werkzeuge, und der Arbeiter schreibt Dateien per `seteuid(pwuser)`); so entstehen keine root-eigenen Dateien, die
     `pwuser` später nicht ändern könnte, und root kann fremde Dateien nicht an den Rechten vorbei lesen.
   - `no-new-privileges` verträgt sich damit: Rechte werden nur abgegeben, nie per `execve` (setuid-Bit, Datei-Capabilities) gewonnen.
     `setpriv --no-new-privs` setzt das Bit für die Werkzeuge zusätzlich selbst.
3. **Entrypoint** (`image/entrypoint.sh`, OpenAI-Zweig):
   - Stufe 1 legt den Schlüssel auf einen Dateideskriptor und startet sich mit `env -u OPENAI_API_KEY` neu. Danach steht er in keiner
     Prozessumgebung mehr (auch nicht in `/proc/<pid>/environ` des Entrypoints, die die Startumgebung zeigt).
   - Stufe 2 (root) hält den Schlüssel nur in einer nicht exportierten Shell-Variable, führt die Vorbereitung (gh-Login, Klonen, Branch,
     Installation) als `pwuser` aus (`setpriv --reuid=pwuser --regid=pwuser --init-groups --inh-caps=-all --no-new-privs`) und startet dann
     den Arbeiter als einzigen root-Prozess; der Schlüssel kommt per stdin (`printf '%s\n' "$KEY" | node … --key-stdin`, `printf` ist ein
     Shell-Builtin, also auch kein Argument).
   - Ohne root bricht der OpenAI-Lauf ab (außer im Testmodus `OPENAI_WORKER_TEST_MODE=1`, der nur lokale API-Adressen erlaubt).
4. **Arbeiter** (`image/openai-worker/`): liest den Schlüssel nur von stdin und nutzt ihn nur im `Authorization`-Header. Jedes Werkzeug
   (`run_command`) startet über den Wrapper (`--tool-wrapper`, obiges `setpriv`) als `pwuser` mit einer explizit aufgebauten Umgebung:
   feste Grundwerte plus `--pass-env`-Namen (`GH_TOKEN`, `REPO`, `ISSUE`, `BRANCH`, `MODEL`, `WORKFLOW`, `PHASE`, `MODE`, `PROVIDER`,
   `FACTORY_WORK`, `FACTORY_DEFAULT_BRANCH`, `FACTORY_BASE_BRANCH`, `FACTORY_BASE_SHA`, `FACTORY_STACK_PREDECESSOR`,
   `NODE_PATH`, `PLAYWRIGHT_BROWSERS_PATH`); Schlüsselnamen werden immer verworfen. Dateiwerkzeuge, Verlauf und
   Ergebnis laufen per `seteuid(pwuser)` (`--file-user`). Als root startet der Arbeiter nur mit Wrapper und Datei-Nutzer.
   Damit kann ein Werkzeug den Schlüssel weder aus seiner Umgebung noch aus `/proc/<pid>/environ|mem` des Arbeiters (fremde UID, nicht
   dumpbar) noch aus einer Datei lesen – er liegt in keiner.
5. **Zweite Linie:** Der Arbeiter entfernt den Schlüssel und alles in Schlüsselform (`sk-…`) aus Werkzeugergebnissen an das Modell,
   Verlauf (`openai.jsonl`), Ergebnis (`openai-result.json`) und Fehlertexten. Der Runner schwärzt vor jeder Veröffentlichung
   (Issue-Kommentare, Logs, Runs-Datei, Metriken) zusätzlich `sk-…`, `sk-proj-…`, `sk-svcacct-…` und `OPENAI_API_KEY=…` (`redact`).

**Tests.** `image/openai-worker/entrypoint.test.ts` startet einen OpenAI-Lauf über den echten Entrypoint gegen den lokalen API-Nachbau;
ein Werkzeug durchsucht Umgebung, `/proc/*/environ`, `/proc/*/cmdline`, Job-Ordner, `$HOME`, `/tmp` und den Pfad der Zugangsdatei nach dem
synthetischen Schlüssel und findet ihn nicht; Modellanfragen, Verlauf, Ergebnis und Ausgaben enthalten ihn nicht.
`image/openai-worker/access.test.ts` prüft die zweite Linie und die Rechte-Naht. Die **UID-Trennung** selbst ist nur als root prüfbar:
Diese Tests werden in der normalen Testumgebung übersprungen und laufen mit `image/zugangstrennung-pruefen.sh` im Job-Image.

**Restrisiken (bewusst nicht abgedeckt):**

- **GH_TOKEN bleibt im Werkzeugbereich** – wie bei Claude. Werkzeuge brauchen es für `git push`, `gh` und `factory-report`. Ein bösartiges
  Zielrepo kann es lesen und im Rahmen seiner Rechte nutzen.
- **Root im Container** gibt es nur für den API-Prozess (und den Entrypoint, der ihn startet), mit drei Capabilities. Eine Lücke im Arbeiter
  selbst (z. B. eine Dateioperation, die doch als root läuft) hätte root-Rechte im Container, aber weiterhin ohne `DAC_OVERRIDE`.
- **`docker inspect` auf dem Host** zeigt die Umgebung des Containers, also auch den Schlüssel. Wer Docker auf dem Host bedienen darf,
  ist ohnehin gleichwertig zu root und kann auch die Zugangsdatei lesen.
- **Kernel- oder Container-Ausbruch** (Lücke im Kernel, in Docker oder in `setpriv`) ist nicht abgedeckt.
- **Testbetrieb ohne root:** Dort laufen alle Prozesse unter einer UID; geprüft wird nur die Filterung (Umgebung, stdin statt Argumente,
  Neustart ohne Schlüssel), nicht die UID-Trennung. Die gehört vor jedem Rollout einmal mit `image/zugangstrennung-pruefen.sh` geprüft.
- **Schlüssel im Arbeiter-Speicher:** Er liegt im Speicher des root-Prozesses; nur root (bzw. `CAP_SYS_PTRACE`, nicht vergeben) könnte ihn lesen.
- **Testschalter `OPENAI_WORKER_TEST_MODE`** im Entrypoint erlaubt eine abweichende Basis-URL (nur lokal) und ein eigenes Playbook.
  Setzbar ist er nur über die Container-Umgebung, also über den Runner; der Runner setzt ihn nie, auch nicht, wenn er selbst ihn in
  seiner Umgebung hat (abgesichert in `runner/limits.test.ts`). Wer Docker auf dem Host bedienen kann, könnte ihn setzen (siehe oben).

**Weitere Restgrenzen:**

- **Ohne `access.cascade`:** Ein OpenAI-Budgetfehler (`budget`) pausiert den Auftrag. Ein erschöpftes Claude-Kontingent bleibt ein
  normaler Fehlschlag. Mit [Zugangs-Kaskade](#zugangs-kaskade) wechselt die Factory bei Guthaben- und Nutzungslimitfehlern auch von
  Claude zum nächsten verfügbaren Zugang. Sind alle Zugänge erschöpft, pausiert der Auftrag unabhängig vom letzten Anbieter.
- **Korrektur einer abgelehnten Auswahl:** Die abgelehnte Angabe steht weiter im Issue und würde wieder gelesen. Den alten Kommentar
  (bzw. die Zeilen im Issue-Text) **bearbeiten oder löschen** und danach einen neuen Kommentar mit der eigenen Zeile `factory-retry` schreiben; nur eine zusätzliche
  richtige Angabe ergibt einen Widerspruch.
- **Prüftore erkennen, verhindern nicht:** Siehe „Phasen mit OpenAI“; für Claude-Läufe gibt es sie noch nicht.

## Verbrauchsausweis

Jeder Lauf weist in der Metrikzeile (`metrics.jsonl`) und in der Runs-Datei (`runs/*.json`) aus:

| Feld | Bedeutung |
|---|---|
| `provider` | `claude` oder `openai` |
| `requestedModel` | angefordertes Modell (`MODEL` des Containers; sonst festgehaltene Auswahl, sonst Config) |
| `reportedModel` | Modell laut Anbieter (Claude: erstes Modell aus `modelUsage`; OpenAI: `model` der letzten Antwort) |
| `phase`, `mode`, `status` | Phase, Art des Laufs und Ergebnis wie bisher (`failed` bei Fehlschlag, `paused` bei Budgetfehler), bei Fehler zusätzlich `errorKind` |
| `job`, `runId` | Auftrag (`<repo>#<issue>`) und Lauf (`<container>@<Startzeit>`) |
| `usage` | normalisierter Verbrauch (unten) oder `null` |
| `costUsd` | **vom Anbieter gemeldeter** Betrag (nur Claude: `total_cost_usd`, bei Abo-Login ein API-Preis-Gegenwert) |
| `costComplete` | `false`: `costUsd` ist nur eine **Untergrenze** oder unbekannt (siehe „Kosten als Untergrenze“ unten), sonst `true` |
| `costEstimateUsd` | **Schätzung** aus der Preistabelle des Betreibers, sonst `null`; dazu `priceModel`, `priceSource`, `priceDate` |

Bisherige Felder (`turns`, `costUsd`, `model`, …) bleiben erhalten. `model` ist das Modell, mit dem der Lauf gestartet wurde; bei Claude ist das
das festgehaltene Modell bzw. bei Altaufträgen das Config-Modell (bisher immer das aktuelle Config-Modell; ohne Config-Änderung identisch).

**Normalisierung** (`runner/usage.ts`). Einheitliche Zählweise für alle Anbieter: `inputTokens` ist die gesamte Eingabe **einschließlich**
Cache, `cachedInputTokens` (aus dem Cache gelesen) und `cacheWriteTokens` (in den Cache geschrieben) sind Anteile davon; `outputTokens` ist
die gesamte Ausgabe **einschließlich** Reasoning, `reasoningTokens` ist ein Anteil davon; `totalTokens` = Eingabe + Ausgabe.
- OpenAI (Responses-`usage`): `input_tokens` enthält die gecachten Tokens bereits (`input_tokens_details.cached_tokens`),
  `output_tokens` das Reasoning (`output_tokens_details.reasoning_tokens`). Cache-Schreiben meldet OpenAI nicht → `null`.
- Claude: `input_tokens` enthält den Cache **nicht**; die Eingabe ist `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
  (fehlt ein Anteil, ist die Eingabe unbekannt). Reasoning meldet Claude nicht getrennt → `null`. Bei mehreren Claude-Aufrufen
  (Workflow `pocock`) schreibt `image/entrypoint.sh` nach jedem Bau-Schritt (`to-tickets`, `implement-spec`, `implement`, `finish`)
  eine Schrittzeile (`factory-step`, Funktion `run_step`) und am Ende die Gesamtzeile (`factory-total`).
  - **Je Schritt zählt eine Ergebniszeile des Aufrufs, nie die Summe.** Laufen Hintergrund-Agenten nach, schreibt ein `claude -p`-Aufruf
    mehrere Ergebniszeilen; `total_cost_usd` und `modelUsage` sind darin kumuliert, `usage` gilt nur für die letzte Runde.
    Die Summe aller Zeilen wäre eine Mehrfachzählung (Befund an entscheidungs-eingang#165: 123,00 statt 21,30 USD).
  - **Höchster Wert je Schritt (#87):** Kosten und Tokens (`total_cost_usd`, `modelUsage`, `usage`) kommen aus der Ergebniszeile mit dem
    höchsten `total_cost_usd`. Warum: In echten Läufen stiegen die kumulierten Werte bisher immer (dann ist die höchste die letzte Zeile,
    Gegenrechnung ee#165 unverändert 21,2974 USD), die CLI sagt das aber nicht zu. Trüge eine nachlaufende Zeile einen kleineren Wert,
    zählte sonst der kleinere (Randfall-Test A: 0,30 statt 5,00 USD). Bei gleichem Höchstwert zählt die spätere Zeile; Zeilen ohne
    `total_cost_usd` zählen nur, wenn keine Zeile einen Wert hat (dann die letzte). Ergebnistext (`result`), Fehlerstatus (`is_error`,
    `subtype`) und der Abbruch wegen Kostengrenze (`error_max_budget_usd`) kommen weiter aus der letzten Ergebniszeile. Die Auswahl
    trifft `run_step` beim Schreiben der Schrittzeile; sie gilt damit für Bau und Einzelaufruf.
  - **Dauer und Runden je Schritt (#90):** `duration_ms` und `num_turns` gelten je Ergebniszeile (Runde), nicht kumuliert. Die
    Schrittzeile trägt daher ihre **Summe über alle Ergebniszeilen** des Schritts (`run_step`); fehlt das Feld in einer Zeile, ist die
    Summe des Schritts `null` (unbekannt, nie stillschweigend zu klein).
  - **Kosten:** `total_cost_usd` dieser Zeile je Schritt, summiert über die Schritte. Damit rechnet auch die Kostengrenze (Restbudget).
  - **Tokens:** je Schritt aus `modelUsage` derselben Zeile, summiert über alle Modelle (`inputTokens`, `outputTokens`,
    `cacheReadInputTokens`, `cacheCreationInputTokens`), in der Gesamtzeile als `usage` (`input_tokens` …). `usage` einer Ergebniszeile
    ist kein Ersatz. Fehlt ein Feld bei einem Schritt, ist es in der Summe `null`.
  - **`duration_ms`, `num_turns`:** Summe der Schrittzeilen, also über alle Runden aller Schritte (nicht die Wanduhr, siehe
    [Dauer und Schrittzahl](#dauer-und-schrittzahl)); `null`, sobald ein Schritt mit Ergebniszeile das Feld nicht kennt (im Bau zählten
    fehlende Runden früher als 0). Dazu `cliComplete`: `false`, sobald eine der Summen `null` ist, ein Schritt keine Ergebniszeile hat
    oder unlesbare Zeilen übersprungen wurden; die Summen sind dann eine Untergrenze bzw. unbekannt.
  - **Wanduhr und Wartezeit je Schritt (#112):** Die Schrittzeile trägt `wallMs` (Ende minus Start des Claude-Aufrufs in ms, `null`,
    wenn die Uhr nicht lesbar war oder zurückgesprungen ist) und `rounds` (Zahl der Ergebniszeilen, 0 ohne Ergebniszeile, `null`,
    wenn die Auswertung des Schritts scheitert und nur die Ersatzzeile geschrieben wird: unbekannt ist nicht 0). Die Gesamtzeile trägt `steps_wall_ms`
    (Summe der `wallMs`), `wait_ms` (Summe je Schritt von max(0, `wallMs` − `duration_ms`), die Wartezeit zwischen Runden) und `steps`:
    je Schritt `{step, wallMs, durationMs, rounds}`, nur Schrittname und Zahlen. Fehlt ein Wert, ist das Feld `null`, nie 0
    (`wait_ms` z. B. schon, wenn ein Schritt keine `duration_ms` kennt). Gilt für Bau und Einzelaufruf.
  - Die Gesamtzeile führt dazu `usageGaps`: je Schritt ohne vollständige Verbrauchsangabe den Schrittnamen und die fehlenden Feldnamen
    (`result` = Schritt ohne Ergebniszeile, `modelUsage`, `modelUsage.<feld>`, `unreadableLines` = unlesbare Zeilen übersprungen, siehe
    unten; `truncated` = nur der Runner: `claude.jsonl` bzw. eine Zeile nur gekürzt gelesen, siehe Zeitlimit-Abbruch; `usage`/`usage.<feld>` nur aus älteren Gesamtzeilen).
    Ist die Liste nicht leer, ist `usageComplete` `false`, und der Laufbericht (`runs/*.json`) enthält das Feld **`usageGaps`**, z. B.
    `[{"step": "implement-spec", "missing": ["modelUsage"]}]`. Inhalte (Ergebnistexte, Prompts) stehen dort nie: Der Runner
  übernimmt nur bekannte Schritt- und Feldnamen, alles andere wird zu `unbekannt`. In `metrics.jsonl` steht nur `usageComplete`.
  Eine Gesamtzeile ohne `usage` und `modelUsage` (Format älterer Basis-Images, Ursache von #50) ergibt `usage` und `reportedModel` `null`
  und `usageComplete: false`; die gemeldeten Kosten (`costUsd`) bleiben erhalten.
- **Einzelaufrufe** (Prüfung, Abnahme, Läufe außerhalb des Pocock-Baus; #86): Kosten und Tokens kommen genauso aus der Ergebniszeile mit
  dem höchsten `total_cost_usd` (#87), die Tokens aus deren `modelUsage`, summiert über alle Modelle (Eingabe = `inputTokens` + `cacheReadInputTokens` + `cacheCreationInputTokens`), nie aus
  `usage` (nur die letzte Runde; Befund hausverwaltung#276: 6.583 statt 12.721 Ausgabe-Tokens). Der Entrypoint behandelt den Aufruf als
  einen Schritt `aufruf` (`run_step`) und schreibt dieselbe Gesamtzeile wie im Bau (Funktion `write_total`); die Regeln stehen also nur
  dort, und der Runner liest nur diese kompakte letzte Zeile (er liest `claude.jsonl` nur als Tail von 500 KB; Ausnahme: fehlende
  Gesamtzeile, siehe Zeitlimit-Abbruch). Liefert der Aufruf keine
  Ergebniszeile, entsteht keine Gesamtzeile: Kosten und Verbrauch bleiben unbekannt (`null`), nicht 0. Ebenso bleibt ein fehlendes
  `total_cost_usd` in der Gesamtzeile eines Einzelaufrufs `null` (Aufruf `write_total aufruf`), fehlende Runden (`num_turns`) in jedem Fall.
  Ist die letzte Zeile eine gewöhnliche Ergebniszeile (z. B. Verbesserungs-Lauf `image/improve.sh`, ältere Images), wendet der Runner
  dieselbe Regel selbst an (`fromClaudeModelUsage` in `runner/usage.ts`). Fehlt `modelUsage` oder bei einem Modell ein Tokenfeld, ist
  das Feld unbekannt, `usageComplete` `false` und `usageGaps` nennt den Schritt `aufruf`, z. B. `[{"step": "aufruf", "missing": ["modelUsage"]}]`.
  `costUsd` (`total_cost_usd`) und `reportedModel` ändern sich dadurch nicht.
- **Unlesbare Zeilen** (#88): Der Entrypoint liest `claude.jsonl` bei jeder Auswertung (bisherige Kosten für das Restbudget, Erkennung
  des Budgetabbruchs, Schrittzeile, Gesamtzeile, Ergebniszeile bei Einzelaufrufen) zeilenweise (`jq -R 'fromjson? | objects'`) und
  überspringt Zeilen, die kein JSON-Objekt sind (z. B. abgeschnittene oder eingestreute Textausgabe). Vorher ließ eine einzige solche
  Zeile die ganze Auswertung scheitern: Kosten unbekannt, jeder Schritt wieder mit vollem Budget (Randfall K: 1/1/1 statt 1/Rest/Rest).
  Hat `run_step` in einem Schritt Zeilen übersprungen, trägt die Schrittzeile deren Anzahl als `unreadable` (nie den Inhalt), und
  `usageGaps` nennt den Schritt mit `unreadableLines`, z. B. `[{"step": "implement-spec", "missing": ["unreadableLines"]}]`;
  `usageComplete` ist dann `false`. Ohne unlesbare Zeilen bleiben Schritt- und Gesamtzeile unverändert. Der Runner nimmt die letzte
  lesbare Zeile von `claude.jsonl`; stehen dahinter unlesbare Zeilen, ergänzt er die Lücke `{"step": "protokoll", "missing": ["unreadableLines"]}`.

- **Kosten als Untergrenze** (#89): `costComplete` steht im Laufbericht (`runs/*.json`) und in `metrics.jsonl`. Es ist `false`, sobald
  ein Schritt keine Kosten geliefert hat (keine Ergebniszeile oder kein `total_cost_usd`; im Bau zählt er dann als 0 USD), unlesbare
  Zeilen übersprungen wurden, die Gesamtzeile fehlt oder `costUsd` unbekannt ist (`null`, z. B. immer bei OpenAI). Dann ist `costUsd`
  nur die Summe der bekannten Schritte. Die Gesamtzeile trägt dazu selbst `costComplete` (`write_total`); bei älteren Gesamtzeilen ohne
  das Feld leitet der Runner es aus `usageGaps` ab (`result` oder `unreadableLines` → `false`).
- **Zeitlimit-Abbruch** (#89): Stoppt der Runner den Container wegen `jobTimeoutMinutes` (Exit-Code 137), schreibt der Entrypoint keine
  Gesamtzeile mehr. Der Runner summiert dann die vorhandenen Schrittzeilen (`factory-step`) selbst, nach denselben Regeln wie die
  Gesamtzeile (je Schritt der von `run_step` gewählte höchste Wert, Tokens aus `modelUsage`), und meldet Kosten und Tokens als
  Untergrenze: `costComplete: false`, `usageComplete: false`. Der angefangene Schritt (Zeilen hinter der letzten Schrittzeile) steht als
  Lücke `{"step": "abgebrochen", "missing": ["result"]}` in `usageGaps`; hat er schon eine Ergebniszeile, zählen deren Kosten mit
  (höchster Wert). Dafür liest der Runner die ganze `claude.jsonl` (höchstens die letzten 256 MB), denn das 500-KB-Ende reicht nach
  langen Schritten nicht bis zur ersten Schrittzeile. Er liest zeilenweise in Blöcken von 1 MB und dekodiert beim Suchen nur Zeilen mit
  `"factory-step"`, hält also nie die ganze Datei im Speicher; ohne Schrittzeilen (z. B. `image/improve.sh`) bleibt es bei dieser Suche.
  Ist die Datei größer als die Grenze, fehlen frühere Schrittzeilen, und `usageGaps` nennt zusätzlich
  `{"step": "protokoll", "missing": ["truncated"]}` (gekürzt gelesen, nicht unlesbar). Eine Zeile des angefangenen Schritts über 16 MB
  wird nicht gehalten und ergänzt `truncated` bei `abgebrochen`. Unlesbare Zeilen am Dateiende stehen als `unreadableLines` bei
  `abgebrochen` (sonst als Lücke `protokoll`).
  Dasselbe gilt für jeden anderen Lauf ohne Gesamtzeile, der Schrittzeilen hat (z. B. Absturz des Entrypoints). Ohne gemeldeten
  Betrag bleibt `costUsd` `null` (Einzelaufruf ohne Ergebniszeile). Auswertung des Zeitlimits selbst (Fehlschlag, Kommentar) unverändert.

**Unbekannt bleibt unbekannt.** Fehlende Werte sind `null`, nie 0. Summen über mehrere Aufrufe oder Läufe eines Auftrags (Wiederaufnahmen)
bilden die Summe der bekannten Werte und sind mit `complete: false` gekennzeichnet, sobald ein Teil fehlt (dann ist die Summe eine Untergrenze).
Ein Feld, das ein Anbieter grundsätzlich nicht meldet (z. B. Reasoning bei Claude), bleibt `null`, ohne die Summe unvollständig zu machen.
Der OpenAI-Arbeiter behält bei einem Aufruf ohne Verbrauchsangabe die Summe der übrigen Aufrufe und meldet `usageComplete: false`
(plus `usageParts`/`usageUnknownParts`); erst wenn kein Aufruf etwas meldet, ist `usage` `null`. Der Runner übernimmt das als Feld
`usageComplete` in `metrics.jsonl` und `runs/*.json`.

**Kostenschätzung nur mit Preistabelle.** Im Code stehen keine Preise. Der Betreiber kann in der Config eine Tabelle pflegen
(USD je 1 Mio. Tokens, Schlüssel = Modellname wie gemeldet oder wie angefordert):

```
"pricing": {
  "<modell>": { "inputPerMTok": <USD>, "cachedInputPerMTok": <USD>, "cacheWritePerMTok": <USD>, "outputPerMTok": <USD>,
                "source": "<URL der offiziellen Preisseite>", "date": "<Stand, JJJJ-MM-TT>" }
}
```

Einträge ohne `source` oder `date` werden ignoriert. Es wird nur geschätzt, wenn alle nötigen Werte bekannt sind (gecachte Eingabe nur mit
`cachedInputPerMTok`, Cache-Schreiben nur mit `cacheWritePerMTok`); sonst ist `costEstimateUsd` `null`. Reasoning wird als Ausgabe berechnet.
Eine Schätzung ist keine Abrechnung und wird nie in `costUsd` geschrieben.

**Auswertung.** `factory-stats` zeigt Läufe, Modelle, Tokens, gemeldete Kosten und Schätzung **je Anbieter** (`--json`: Feld `anbieter`)
und **je Auftrag** (Feld `job`, Summe über alle Läufe und Wiederaufnahmen; `--json`: Feld `auftraege`).
Altzeilen ohne `provider` zählen als Claude, ohne `usage` als „unbekannt“. Teilsummen erscheinen als „mind. …“ bzw. „unvollständig“.

### Dauer und Schrittzahl

Der Laufbericht (`runs/*.json`) trennt zwei Dauerfelder (#90):

| Feld | Bedeutung |
|---|---|
| `cliDurationMs` | **CLI-Dauer**: Summe der vom Anbieter gemeldeten Laufzeit. Bei Claude `duration_ms` **aller Ergebniszeilen (Runden)** je Schritt bzw. Einzelaufruf, über alle Schritte summiert; ohne Container-Start, Setup und Wartezeit zwischen den Schritten. Bei OpenAI die Laufzeit des Arbeiters. |
| `wallSeconds` | **Wanduhr** des Containers von Start bis Ende (wie `seconds` in `metrics.jsonl`), vom Runner gemessen |
| `turns` | **Schrittzahl**: bei Claude Summe von `num_turns` aller Ergebniszeilen (Runden) aller Schritte; bei OpenAI die API-Aufrufe ohne Wiederholungen |
| `cliComplete` | `false`: `cliDurationMs` bzw. `turns` sind nur eine **Untergrenze** oder unbekannt (`null`), sonst `true` (auch in `metrics.jsonl`) |

Warum Summen: Laufen Hintergrund-Agenten nach, schreibt ein Claude-Aufruf mehrere Ergebniszeilen; `duration_ms` und `num_turns` gelten
je Zeile. Früher zählte je Schritt nur die letzte Zeile (Befund ee#165: 52 statt 91 Minuten CLI-Dauer bei rund 157 Minuten Wanduhr,
29 statt 74 Runden). Kosten und Tokens dagegen sind kumuliert und bleiben beim höchsten Wert je Schritt (nicht summiert).
Die CLI-Dauer bleibt meist kleiner als die Wanduhr (Start, Setup, Warten auf Hintergrund-Agenten).

`cliComplete` ist `false`, wenn eine Runde Dauer oder Runden nicht meldet (die Summe ist dann `null`), ein Schritt keine Ergebniszeile
hat, unlesbare Zeilen übersprungen wurden, die Gesamtzeile fehlt (Zeitlimit-Abbruch: der Runner summiert die bekannten Schrittzeilen und
die Runden des angefangenen Schritts) oder die Gesamtzeile aus einem älteren Image ohne `cliComplete` stammt (dort nur die letzte Runde
je Schritt). Ohne Gesamtzeile (z. B. `image/improve.sh`) summiert der Runner alle Ergebniszeilen in `claude.jsonl`; reicht das gelesene
Ende (500 KB) nicht bis zum Anfang, ist die Summe eine Untergrenze.

Die Log-Zeile `job:finished` nennt beides gerundet als `cliDurationMinutes` (bisher `cliMinutes`) und `wallMinutes`, dazu `turns` und
`cliComplete`.

Aufteilung der Wanduhr (#113), in `job:finished` und `metrics.jsonl`, aus der Gesamtzeile des Entrypoints, gerundet auf Minuten wie oben:

| Feld | Bedeutung |
|---|---|
| `stepsWallMinutes` | Summe der Wanduhr aller Schritte (`steps_wall_ms`) |
| `waitMinutes` | Wartezeit zwischen Runden (`wait_ms`), z. B. auf Hintergrund-Agenten |
| `outsideStepsMinutes` | Wanduhr des Containers minus Schritt-Wanduhr (Setup vor dem ersten, Zeit nach dem letzten Schritt), nie negativ |
| `maxRounds` | höchste Rundenzahl (`rounds`) eines Schritts; `null`, sobald ein Schritt `rounds: null` hat |

Fehlt ein Wert (ältere Gesamtzeile ohne diese Felder, keine Gesamtzeile etwa nach Zeitlimit-Abbruch, `wait_ms` null, Wanduhr unbekannt),
ist das Feld `null`, nie 0. `runs/*.json` bleibt unverändert.

## Phasen mit OpenAI (#11)

Ein OpenAI-Auftrag durchläuft dieselben Phasen wie ein Claude-Auftrag: **Prüfung → Bau → Abnahme**, jede ein eigener Container-Lauf.
Der Entrypoint wählt den Arbeiter nach `PROVIDER` (fehlt die Variable: Claude, unverändert).

**Anweisungen.** Claude-Slash-Commands, Skills und Sub-Agents werden für OpenAI nicht vorausgesetzt. Stattdessen liegen in `image/openai/`
(im Image `/factory/openai/`) ausdrückliche Schrittfolgen, die mit den Arbeiter-Werkzeugen (Dateien + `run_command`) ausführbar sind:
`check.md`, `build.md`, `build-pocock.md`, `accept.md` und `zusatz.md`. Der Entrypoint stellt daraus zusammen:

| Arbeiter-Eingabe | Inhalt |
|---|---|
| Auftrag (`/work/openai-auftrag.md`) | `/work/prompt.md` + Phasenanweisung (`$ISSUE`, `$FACTORY_DEFAULT_BRANCH` ersetzt) |
| Instruktionen (`/work/openai-anweisungen.md`) | Playbook des Workflows (bzw. Factory-Playbook) + `zusatz.md` (Slash-Commands/Skills/Sub-Agents gibt es nicht, Werkzeuge, Regeln) |

Den Standard-Branch ermittelt die Vorbereitung (als `pwuser`, `gh repo view`) und legt ihn in `/work/default-branch`; Stufe 2 gibt ihn als
`FACTORY_DEFAULT_BRANCH` an die Werkzeuge weiter. `FACTORY_BASE_BRANCH` und `FACTORY_BASE_SHA` bezeichnen die tatsächlich ausgecheckte Basis; bei Stapelläufen enthält `FACTORY_STACK_PREDECESSOR` zusätzlich die Kartennummer des direkten Vorgängers. Siehe [Stapelzweige](stapelzweige.md).

**Bau im Workflow pocock: ein Lauf.** Bei Claude ruft die Factory mehrere Befehle nacheinander auf. Für OpenAI gibt es genau einen
Arbeiter-Aufruf mit ausdrücklicher Schrittfolge (Tickets lesen, umsetzen, committen, pushen, `factory-verify`, PR nach Vorlage,
`factory-report built`). Begründung: ein Ergebnis (`openai-result.json`) und ein Verbrauch pro Lauf, die Grenzen des Arbeiters (Schritte,
Zeit, Tokens) gelten für den ganzen Bau, und der Runner wertet den Lauf ohne Sonderfall aus. Neue Sub-Issues legt der OpenAI-Bau nicht an;
gibt es keine, sind die User Stories der Spec die Arbeitsliste.

**Technisch geprüfte Regeln (nicht nur per Prompt)** – für OpenAI dieselben wie für Claude:
- `/scenarios` wird nur in der Prüfung (schreibend) und in der Abnahme (`:ro`) eingehängt, im Bau nicht (`dockerRunArgs`).
- `finish()` wertet Endstatus, Fehlschlag und Zeitlimit über den Anbietervertrag aus. Bei Erschöpfung gelten die Regeln der
  [Zugangs-Kaskade](#zugangs-kaskade) bzw. ohne Kaskade die OpenAI-Budgetpause. `checkBuild` verlangt
  grünes `verify.json` mit genau der gepushten SHA und lehnt PRs ab, die die Spec ändern.
- `factory-report` und `factory-verify` schreiben nach `$FACTORY_WORK` (Standard `/work`).
- **Prüftore nur für OpenAI-Läufe** (`runner/guard.ts`): Vor dem Start hält der Runner den SHA-256 des Issue-Texts (Spec) und den SHA des
  Standardzweigs fest (`state/<repo>__<n>.guard.json`; ist der Standardzweig nicht ermittelbar, startet der Lauf nicht). `finish()` vergleicht
  danach: Issue-Text unverändert, Standardzweig unverändert, Pull Request (`gh pr view factory/<n> --json mergedAt,autoMergeRequest`) weder
  gemergt noch mit Auto-Merge. Ein Verstoß (oder fehlende Startwerte) lässt den Lauf mit der Meldung „Prüftor verletzt“ fehlschlagen
  (nie „pausiert“). **Ehrlich:** Das erkennt Verstöße nachträglich, verhindert sie aber nicht – der Job hat ein GitHub-Token mit
  Schreibrechten. Zurückgedreht wird nichts automatisch; ein Mensch prüft Issue, Standardzweig und PR. Ein Push auf den Standardzweig
  durch einen Menschen während des Laufs führt ebenfalls zum Fehlschlag (Fehlalarm, dann einfach erneut anstoßen).
  Für Claude-Läufe gibt es diese Tore (noch) nicht; dort gilt weiter nur `checkBuild`. Übernahme für Claude ist ein möglicher späterer Schritt.

**Tests.** `runner/main.test.ts` (Mounts je Phase, `finish`/`checkBuild` mit OpenAI-Ergebnisdatei), `image/openai/phasen.test.ts`
(Zusammenstellung je Phase, keine Slash-Commands, Claude-Regression mit gefälschtem `claude`), `image/openai/nachbau-e2e.test.ts`
(Nachbau-Ende-zu-Ende: temporäres Bare-Repo, gefälschtes `gh`, Responses-Nachbau mit Skript pro Phase, echter Entrypoint im Testmodus,
echte `factory-report`/`factory-verify`/`dockerRunArgs`/`finish`; Gegenprobe mit abweichender SHA; kein Merge, kein Push auf `main`,
alle Anfragen nur an den Nachbau).

**Grenzen.** Ob ein echtes Modell den Anweisungen zuverlässig folgt, prüft der Nachbau nicht (die Modellantworten sind geskriptet).
Die schreibgeschützte Abnahme ist im Test per Dateirechten nachgestellt (ohne root); im Betrieb erzwingt sie `docker -v …:ro`.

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
| 429 mit Budget-Code: `insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `api_key_spend_limit_exceeded`, `organization_usage_limit_exceeded` | nein | `budget` → **Wechsel mit Kaskade, sonst Pause** | `api_error` |
| sonstige 4xx (ungültige Anfrage) | nein | `request` | `api_error` |
| 429 Rate-Limit (`rate_limit_exceeded`, `slow_down`, …) | ja | `rate_limit` | `api_error` |
| 408, 409, 5xx (z. B. 500, 503 `server_is_overloaded`) | ja | `api` | `api_error` |
| abgebrochene Verbindung (auch mitten im Körper) | ja | `api` | `api_error` |
| beschädigte Antwort (kein JSON, keine `output`-Liste) | ja | `api` | `bad_response` |
| Netzwerk-Timeout eines Aufrufs (`requestTimeoutMs`) | ja | `timeout` | `timeout` |

Wiederholt wird höchstens `maxRetries` mal pro Schritt (Standard 4; CLI `--max-retries`), mit exponentiellem Backoff und Jitter
(`retryBaseDelayMs` 2 s, Stufe höchstens `retryMaxDelayMs` 60 s). Ein `Retry-After` des Servers (Sekunden oder HTTP-Datum) hat Vorrang.
Würde die Wartezeit das Laufzeitbudget (`maxDurationMs`) überschreiten, endet der Lauf sofort mit der Fehlerart des letzten Fehlers.
Wiederholungen zählen nicht als Schritt (`turns`), sondern im zusätzlichen Ergebnisfeld `retries`. Nur die optionale [Zugangs-Kaskade](#zugangs-kaskade) kann nach einem Budgetfehler den Zugang wechseln.

Meldungen enthalten keine Zugangswerte: Der Arbeiter entfernt den eigenen Schlüssel und alles im Format `sk-…` aus Ergebnis und Verlauf
(auch wenn der Server ihn zurückspiegelt); der Runner schwärzt zusätzlich in `redact` (`sk-…`, `OPENAI_API_KEY=…`) vor Issue-Kommentar, Runs-Datei und Log.

### Pausierte Aufträge

- Ohne Kaskade setzt der Runner bei `errorKind: "budget"` (außer bei selbst beendeten Läufen) Status **`paused`**.
  Mit Kaskade gilt das erst, wenn kein Zugang mehr verfügbar ist. Die Factory setzt das Label `factory:paused`, aktualisiert
  die Board-Spalte auf „Pausiert“ und schreibt einen Kommentar mit Marker `<!-- software-factory:paused:<phase> -->`.
- Danach startet **nichts automatisch**: kein Anbieterwechsel, keine Wiederholung, auch gewöhnliche Kommentare lösen nichts aus.
- **Fortsetzung:** eine berechtigte Person (Factory-Login oder `allowedUsers`) schreibt einen Kommentar mit der eigenen Zeile

  ```
  factory-resume
  ```

  Die Factory protokolliert das mit einem Kommentar (Marker `<!-- software-factory:resumed:<phase> -->`: wer, wann, welche Phase) und setzt
  die pausierte Phase im Modus `retry` fort: ohne Kaskade mit demselben Anbieter, mit Kaskade mit einem verfügbaren Zugang.
  Scheitert der Start danach, gilt der Protokoll-Kommentar weiter als Freigabe.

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

## Optionale Zusatzstufe für private Projekte

### User Stories

- Als Betreiber möchte ich jedes Projekt einzeln freigeben. Unklare oder öffentliche Ziele sollen die bisherige Kaskade verwenden.
- Als Auftraggeber möchte ich Prüfung, Bau und Abnahme fortsetzen können, wenn der erste Zugang erschöpft ist.
- Als Prüfer möchte ich nur Änderungen am geprüften Stand übernehmen und die Testszenarien vom Bau getrennt halten.

Die Stufe ist standardmäßig aus. Sie gilt ausschließlich für Factory-Aufträge. Nur wenn
`access.extra.enabled` exakt `true` ist und `access.extra.repos` den vollständigen Projektnamen
als exakten Eintrag enthält, prüft die Factory die Sichtbarkeit. Keine Platzhalter oder
Gruppenfreigaben. Der Dienst muss denselben Namen und den privaten Status eindeutig bestätigen.
Eine fehlende Antwort, ein Namenswechsel oder ein Widerspruch schließt die Stufe aus.
Vor dem Modellstart wird der Nachweis erneut verlangt. Eine Freigabe setzt voraus, dass
die Verarbeitung und mögliche Speicherung der Inhalte beim Anbieter zulässig ist.

Die Zusatzstufe folgt auf `anthropic-key-1`. Fehlt dieser Eintrag, bleibt die Reihenfolge unverändert.
Eine Anbieterwahl zieht ausschließlich reguläre Einträge vor. Die Zusatzstufe übernimmt
das ursprünglich bestätigte OpenAI-Modell, auch bei einer Wiederaufnahme. Beim Wechsel
von einem anderen Anbieter gilt `openai.defaultModel`. Das Modell muss in `openai.models`
freigegeben sein. Die Zusatzstufe bricht bei fehlender oder ungültiger Wahl und bei
Modellablehnung ab. Sie probiert kein Ersatzmodell.

Der Laufbericht enthält bei einem Fehler die Klasse (`errorKind`) und, soweit bekannt,
den Schritt (`errorStage`). Beispielsweise bedeutet `model` bei `exec`, dass der
Modellaufruf die Auswahl abgelehnt hat. Freie Fehlertexte bleiben ausgeblendet.

Der Schutzfilter prüft neue Zeilen, Kontext und Metadaten des Baupatches. Reine
Löschzeilen in vollständig erkannten Diff-Blöcken lösen keine Sperre aus. Bei
Änderungen zählt die neue Zeile, auch beim identischen Wiedereinfügen. Reicht
ein Treffer über die Löschung hinaus, prüft der Runner den vollständigen Patch.
Benachbarte Python-Literale werden auch als zusammengesetzter Wert geprüft.
Ist ein betroffener Python-Ausschnitt nicht eindeutig lesbar, bleibt der Patch
gesperrt. Git liefert Rename- und Copy-Ziele als vollständige Hinzufügungen.
Unaufgelöste Metadaten und undurchsichtige Ziele bleiben gesperrt. Fehlt ein
geprüfter Zielinhalt, kann die Diagnose den Dateinamen ausblenden.
Im lokalen Laufbericht enthält `patchFilter` je Versuch bis zu 50 Fundstellen mit
`attempt`, `file`, `line` und `pattern`. Die Zeile zählt ab 1 im neuen Stand,
bei Löschungen im alten Stand (`side: old`). Für Metadaten ohne Quellzeile
gilt die Zeile im Patch (`side: patch`). Unsichere Dateinamen werden ausgeblendet.
Werte und Quellzeilen gehören weder in die Diagnose noch in den Korrekturhinweis.

Erkennt der Filter einen dem Runner bekannten Zugangswert (ab acht Zeichen), endet der Bau sofort.
Dasselbe gilt, wenn mehr als 50 unterschiedliche Wertformen für die Folgeprüfung nötig wären.
Bei einem reinen Mustertreffer darf er einmal im selben Arbeitsverzeichnis nachbessern.
Das Zeitlimit läuft weiter und der Runner prüft die Freigabe vor dem zweiten Aufruf erneut.
Der erste Befund bleibt auch bei Erfolg im Bericht. Bei einer Rückfrage wird kein Patch weitergegeben.
Jeder weitere Treffer führt zu `output / patch / patch-filter`. Auch das bloße Entfernen
des Schlüsselworts genügt nicht. Auch der Folgepatch durchläuft dieselbe Prüfung.

Mit `access.extra.maxParallel` lässt sich die Zahl gleichzeitiger Läufe für alle
Projekte zusammen einstellen. Ohne Angabe ist ein Lauf erlaubt. Gültig sind ganze Zahlen
von 1 bis 6. Andere Werte führen zu einem Konfigurationsfehler.

Die Prüfstation hat unabhängig davon einen eigenen Platz. Die Gesamtgrenze `maxParallel`
und die Projektgrenze `maxParallelPerRepo` gelten weiterhin für beide. Zwei Läufe der
Zusatzstufe und eine Prüfung gleichzeitig benötigen also mindestens drei freie Gesamtplätze.
Jeder Lauf belegt seinen Platz von der Vorbereitung bis zum Aufräumen. Bei voller Belegung
oder fehlender Anmeldung im Standardprofil überspringt die Kaskade die Zusatzstufe mit einer Meldung.
Beim getrennten Profil hält eine fehlende, ungültige oder nicht prüfbare Anmeldung
den Auftrag an. Die Kaskade wechselt auch dann nicht zum nächsten Zugang, wenn
die Anmeldung erst während des Modellaufrufs abläuft.

Jeder Lauf durchläuft die Sperrprüfungen in seiner eigenen Arbeitskopie. Ein Nutzungslimit
sperrt neue Starts der Zusatzstufe bis zur gemeldeten Ortszeit, bei unklarem Zeitpunkt für 24 Stunden.
Bei mehreren Meldungen gilt die späteste Rücksetzzeit. Laufende Prüfungen und bereits
gestartete Modellaufrufe dürfen ihre Ergebnisse weiter abliefern.
Andere Ausführungsfehler lösen keinen automatischen Wechsel aus.

Nur der Bau darf in einer frischen Arbeitskopie schreiben. Die übrigen Phasen lesen ausschließlich.
Die Befehle haben keinen Netzzugriff. Der Job übernimmt Änderungen nur am vereinbarten Commit,
führt die Pflichtprüfungen durch und veröffentlicht auf dem Zweig der Karte. Der Bau erhält
keine gesonderten Abnahmeszenarien. Eine Freigabe für andere Anwendungen ergibt sich daraus nicht.

### Projektkontext und zusätzliche Quellen

Runner und Job-Image müssen zusammen aktualisiert werden. Der Job übergibt das Playbook,
die Workflowbeschreibung und vorhandene Projektunterlagen aus dem geprüften Git-Stand.
Dazu gehören `CLAUDE.md`, `docs/briefing.md`, `docs/PRD.md`, `docs/stack.md`,
`docs/design-system.md` und Markdown-Dateien direkt unter `docs/agents`.
Die Auswahl ist auf 64 Dokumente mit insgesamt 250 000 Bytes begrenzt. Die gesamte
Anfrage des Jobs darf 500 000 Bytes umfassen. Bei Überschreitung bricht der Job ab.
Weitere Projektdateien bleiben in der isolierten Arbeitskopie lesbar.

Das Profil der Zusatzstufe darf keine globalen `AGENTS.md` oder `AGENTS.override.md` enthalten.
Mit `access.extra.dedicatedProfile` auf `true` verwendet sie ein eigenes Profil
(`.codex-factory`). Dieses muss vorab separat eingerichtet und angemeldet werden.
Die Prüfstation behält ihr Profil. Der Runner kopiert keine Anmeldedaten.

Standardmäßig erhält das Modell keine Dokumente aus anderen Projekten.
Jeder Eintrag in der optionalen Liste `access.extra.sources` gibt genau eine Datei frei.

| Feld | Bedeutung |
|---|---|
| `target` | Vollständiger Name des freigegebenen privaten Zielprojekts |
| `issue` | Positive ganzzahlige Kartennummer im Zielprojekt |
| `repo` | Vollständiger Name des privaten Quellprojekts |
| `commit` | Fester Commit mit 40 kleinen Hexadezimalzeichen |
| `path` | Relativer Pfad einer regulären UTF-8-Datei mit Endung `.md` oder `.txt` |

Der Runner lädt höchstens acht Dateien mit zusammen 160 000 Bytes je Karte.
Er prüft Namen und private Sichtbarkeit der Quelle vor und nach dem Lesen sowie
vor dem Modellstart. Ein fehlender Nachweis, ein Link oder ein unvollständiger
Dateibaum stoppt den Lauf. Die Freigabe gilt für alle Phasen der Karte.
Nur für das Zielprojekt geeignete Inhalte freigeben. Der Modelllauf selbst bleibt offline.

### Fehlerdiagnose

Die zulässigen Antworten richten sich nach Phase und Abnahmerunde.
Der Laufbericht enthält bei Worker-Fehlern eine bereinigte Kurzdiagnose in `errTail`.
`errorStage` und `errorCode` unterscheiden beispielsweise eine unzulässige
Antwort von einem zu großen Patch oder einem abgelaufenen Zeitlimit der Patch-Erzeugung.
Vor dem Entfernen des Containers sichert der Runner die letzten 200 Logzeilen
als `.job.log` mit Modus 0600. Er übernimmt nur bekannte Ereignisse aus beiden
Ausgabekanälen und ersetzt freie Texte. Scheitert die Sicherung, bleibt der Container
bis zum nächsten Versuch erhalten.

### Lokale Quarantäne bei einer Patch-Sperre

Auf dem Mac Studio sichert der Runner jeden vom Schutzfilter beanstandeten Versuch vor der Korrektur bzw. vor der endgültigen Ablehnung. Die Originaldateien liegen flach unter `/private/var/software-factory-quarantaene`, außerhalb der Git-Arbeitsbäume und Jobdaten. Dateinamen enthalten Abrufzeit (Unix-Millisekunden), eine gekürzte Prüfsumme des Repositorynamens, Kartennummer, Versuch und eine zufällige Kennung.

Der root-Runner ermittelt die UID des lokalen Kontos von Thomas und überträgt ihm das Eigentum. Der Ordner hat Modus 0700, jede Datei 0600. Die Ablage wird in keinen Container eingebunden. Der Zugriff zur Sichtung liegt bei Thomas. KI-Sitzungen des Leitstands lesen die Quarantäne nicht. Die Speicherung setzt auf macOS die leere, reguläre Datei `/private/etc/software-factory-quarantine.enabled` mit Eigentümer root und Modus 0600 voraus. Thomas richtet sie ausschließlich auf dem Studio ein. Der Runner prüft sie vor jeder Speicherung. Die Bereinigung läuft unabhängig von dieser Einstellung und vom Rechnernamen.

Jeder Poll entfernt Einträge ab einem Alter von 14 Tagen und anschließend den leeren Ordner, auch während einer GitHub-Pause. Nach einem Stillstand erfolgt die Bereinigung beim nächsten Poll. Der Löschbericht enthält Anzahl und Altersgrenze. Kann ein gesperrter Patch nicht sicher abgelegt werden, bleibt er gesperrt.
