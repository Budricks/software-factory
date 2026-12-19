# Betrieb: Aufträge mit OpenAI

Anleitung für den Betreiber: wie einzelne Aufträge statt mit Claude mit einem OpenAI-Modell laufen, welche Grenzen gelten, wie man
abbricht, pausierte Aufträge fortsetzt, einen kleinen Pilot fährt und wieder zurückgeht.

**Claude bleibt der Standard.** Ohne Angabe im Issue läuft jeder Auftrag wie bisher mit Claude. Auch der Runner selbst braucht weiterhin
einen Claude-Zugang (`CLAUDE_CODE_OAUTH_TOKEN` oder `ANTHROPIC_API_KEY`), sonst startet er nicht. Der Verbesserungs-Lauf
(`factory-improve`) läuft immer mit Claude.

Technische Einzelheiten (Vertrag, Fehlerarten, Zugangstrennung, Verbrauchsfelder) stehen in [providers.md](providers.md). Diese Anleitung
verlinkt dorthin, statt sie zu wiederholen.

> **Nichts hiervon passiert automatisch.** Alle Schritte unten sind manuell und für den Betreiber gedacht. Beim Bau dieser Version
> (Tickets, Tests, PR) wurde keiner davon ausgeführt: kein Dienst verändert oder neu gestartet, kein Schlüssel angelegt, kein Live-Aufruf
> an OpenAI. OpenAI wird erst nach geprüfter Freigabe aktiviert (siehe [Rollout](#rollout-manuell-versionsgebunden)).

## Inhalt

- [Auswahl je Auftrag](#auswahl-je-auftrag)
- [Zugang: die Schlüsseldatei](#zugang-die-schlüsseldatei)
- [Modell-Allowlist](#modell-allowlist)
- [Grenzen eines Laufs](#grenzen-eines-laufs)
- [Kosten und Verbrauch](#kosten-und-verbrauch)
- [Abbruch eines laufenden Auftrags](#abbruch-eines-laufenden-auftrags)
- [Pause bei Budgetfehlern und Fortsetzung](#pause-bei-budgetfehlern-und-fortsetzung)
- [Rollout (manuell, versionsgebunden)](#rollout-manuell-versionsgebunden)
- [Kleiner Pilot](#kleiner-pilot)
- [Rückweg](#rückweg)
- [Architekturentscheidungen](#architekturentscheidungen)
- [Verbleibende Grenzen](#verbleibende-grenzen)
- [Erweiterbarkeit: späterer selbst gehosteter Anbieter](#erweiterbarkeit-späterer-selbst-gehosteter-anbieter)

## Auswahl je Auftrag

**Format.** Eigene Zeilen im Issue-Text oder in einem Kommentar, **bevor** der erste Lauf beginnt (Issue im Status „Neu“):

```
factory-provider: openai
factory-model: gpt-6.2-sol
```

- `factory-provider` ist `openai` oder `claude` (Groß-/Kleinschreibung egal).
- `factory-model` ist optional und nur bei `openai` erlaubt. Ohne Angabe gilt `openai.defaultModel` aus der Config.
  Claude nutzt das Modell aus der Config (`model`), das beim ersten Lauf gilt, und behält es für den ganzen Auftrag.
- Nur eigene Zeilen außerhalb von Code-Blöcken zählen; Erwähnungen im Fließtext nicht.

**Wer darf wählen.** Nur berechtigte Personen: der Factory-Login und `allowedUsers` aus der Config (dieselbe Regel wie bei Antworten).
Der Issue-Text zählt nur, wenn der Issue-Autor berechtigt ist. Kommentare anderer, Inhalte des Zielrepos und Werkzeugausgaben werden nie ausgewertet.

**Bestätigung.** Vor dem ersten Lauf schreibt die Factory einen Kommentar „Anbieter festgelegt“ mit der Zeile
`provider=openai model=<modell>`. Ab dann sieht man im Issue, womit der Auftrag läuft.

**Festhalten.** Ohne `access.cascade` gilt die Auswahl für den ganzen Auftrag: Prüfung, Bau und Abnahme sowie jede Wiederaufnahme
(Antwort, Änderungswunsch, Retry, Rework, Fortsetzung nach Pause). Mit [Zugangs-Kaskade](#zugangs-kaskade) hat eine ausdrückliche Wahl
beim Erststart Vorrang; bei Erschöpfung übernimmt die Kaskade auch für Folgephasen. Spätere Kommentare, Änderungen am Issue-Text,
Labels oder neue Standardmodelle (`model`, `openai.defaultModel`) überschreiben die festgehaltene Auswahl nicht.
Einen Änderungswunsch im Review startet nur ein Kommentar mit der eigenen Zeile `factory-change`, einen neuen Versuch nach
einem Fehlschlag (`factory:failed`) nur `factory-retry`, eine Fortsetzung nach Pause nur `factory-resume`; gewöhnliche Kommentare
im Review oder nach Fehlschlag lösen keinen Lauf aus (Ereignis `kommentar-ohne-befehl` im runner.log, dazu einmal je Kommentar ein
Hinweis der Factory auf die fehlende Zeile). Eine Befehlszeile zählt auch im Codeblock (```), wie bei `factory-resume`; die Meldungen der Factory zeigen sie dort zum Kopieren. Antworten auf Rückfrage
oder Ablehnung bleiben normaler Text, eine Befehlszeile braucht es dort nicht.
Quelle der Wahrheit ist die Datei des Runners (`state/<repo>__<n>.provider.json`, nie im Job-Container sichtbar). Der Bestätigungskommentar
zählt nur, wenn die Datei fehlt und er vor dem ersten Lauf liegt. Altaufträge ohne festgehaltenes Modell laufen wie bisher mit dem
jeweiligen Config-Modell. Einzelheiten: [providers.md – Anbieterwahl je Auftrag](providers.md#anbieterwahl-je-auftrag).

**Ablauf mit OpenAI.** Wie bei Claude sind Prüfung, Bau und Abnahme getrennte Läufe in eigenen Containern, mit denselben Prüftoren
(`factory-verify` auf dem gepushten Commit, unabhängige Abnahme mit den Testszenarien, Merge nur durch dich). Im Container arbeitet statt
Claude Code der OpenAI-Arbeiter (`image/openai-worker/`) über die Responses API.

**Fehlerfälle (kein Start, kein Ausweichen auf Claude).** In diesen Fällen schreibt die Factory **vor** jedem Container-Start einen
Fehlerkommentar und setzt den Status „Fehlgeschlagen“:

| Fall | Abhilfe |
|---|---|
| Widersprüchliche Angaben (zwei verschiedene Anbieter oder Modelle) | falsche Zeilen bearbeiten oder löschen |
| `factory-model` ohne `factory-provider`, oder `factory-model` bei `claude` | Zeile ergänzen bzw. entfernen |
| Unbekannter Anbieter oder ungültiger Wert | auf `openai`/`claude` korrigieren |
| Modell nicht in `openai.models`, keine Allowlist, kein `openai.defaultModel` | Modell korrigieren bzw. Config ergänzen |
| Schlüsseldatei fehlt, ist leer, ein Symlink, keine normale Datei oder Rechte offener als 0600 | [Schlüsseldatei](#zugang-die-schlüsseldatei) korrigieren |

Danach einen Kommentar mit der eigenen Zeile `factory-retry` schreiben; solange noch kein Lauf begonnen hat, wertet die Factory die Auswahl neu aus. Eine schon festgehaltene
Auswahl wird bei **jedem** Start erneut gegen Allowlist und Schlüsseldatei geprüft.

## Zugang: die Schlüsseldatei

Der OpenAI-Schlüssel steht **nicht** in `secrets.env`, sondern in einer eigenen Datei (Config `openaiKeyFile`, Standard
`/etc/software-factory/openai.key`). Der Runner liest sie vor jedem Start eines OpenAI-Laufs und lehnt ab, wenn sie fehlt, leer ist,
ein Symlink oder keine normale Datei ist oder ihre Rechte offener als `0600` sind. Inhalt: der Schlüssel in der ersten Zeile.

Anlegen auf dem Server (als root; der Schlüssel wird verdeckt eingegeben und landet nicht in der Shell-History):

```bash
sudo bash -c 'umask 077; read -rsp "OpenAI-Schlüssel: " K; echo; printf "%s\n" "$K" > /etc/software-factory/openai.key; unset K'
sudo chown root:root /etc/software-factory/openai.key
sudo chmod 600 /etc/software-factory/openai.key
sudo ls -l /etc/software-factory/openai.key   # erwartet: -rw------- 1 root root …
```

Bei der Eingabe `<DEIN-SCHLÜSSEL>` einfügen. Die Datei hat danach genau eine Zeile: `<DEIN-SCHLÜSSEL>`. Echte Schlüssel gehören nie
in das Repo, in Issues, in die Config oder in Logs.

Wie der Schlüssel danach getrennt bleibt (nur im API-Prozess, nicht bei den Werkzeugen des Modells): [providers.md – Zugangstrennung und Restrisiken](providers.md#zugangstrennung-und-restrisiken).

**Schlüssel tauschen:** Datei wie oben neu schreiben. Der Runner liest sie vor jedem Start neu; kein Neustart nötig.

## Modell-Allowlist

Ein Issue darf nur Modelle wählen, die in der Config freigegeben sind (`/etc/software-factory/config.json`):

```json
"openaiKeyFile": "/etc/software-factory/openai.key",
"openai": {
  "models": ["gpt-6.2-astra", "gpt-6.2-sol"],
  "defaultModel": "gpt-6.2-astra"
}
```

- `openai.models` leer oder fehlend: jede OpenAI-Auswahl wird abgelehnt. Im Code gibt es **keine** Modell-Voreinstellung.
- `openai.defaultModel` muss in `openai.models` stehen.
- Der Runner liest die Config in jeder Runde neu; Änderungen gelten ab dem nächsten Start.

**Beleg.** Die Werte oben sind der Vorschlag aus `factory.config.example.json`, belegt mit der offiziellen Modellübersicht
https://developers.openai.com/api/docs/models (abgerufen am 06.12.2026): `gpt-6.2-astra` als empfohlenes Flaggschiff für komplexes Reasoning
und Coding, `gpt-6.2-sol` als Alltagsmodell für Coding und Agenten; beide laut Seite mit Function Calling und Responses API.
Zitate: [providers.md – Config](providers.md#config). **Vor der Aktivierung erneut gegen die Modellübersicht prüfen** und Datum im Feld
`_quelle` der eigenen Config nachtragen.

## Grenzen eines Laufs

Jeder OpenAI-Lauf (eine Phase: Prüfung, Bau oder Abnahme) hat Grenzen im Arbeiter. Standardwerte aus `DEFAULT_LIMITS` in
`image/openai-worker/worker.ts`; die ersten sechs lassen sich über die Config ändern (siehe unten):

| Grenze | Standard | Bei Erreichen |
|---|---|---|
| Schritte (`maxSteps`, API-Aufrufe je Lauf) | 200 | Abbruch, `stopReason: max_steps`, Lauf fehlgeschlagen |
| Laufzeit (`maxDurationMs`) | 80 Minuten | Abbruch, `stopReason: timeout` |
| Tokens (`maxTotalTokens`, Eingabe + Ausgabe summiert über alle Aufrufe des Laufs) | 5 000 000 | Abbruch, `stopReason: token_budget` |
| Zeit je Werkzeugbefehl (`toolTimeoutMs`) | 10 Minuten | Befehl wird beendet, das Modell bekommt die Meldung; der Lauf geht weiter |
| Ausgabe je Werkzeugergebnis (`maxToolOutputChars`) | 20 000 Zeichen | gekürzt an das Modell; der Lauf geht weiter |
| Wiederholungen je Schritt (`maxRetries`) | 4 | danach Fehlschlag mit der Fehlerart des letzten Fehlers |
| Backoff (`retryBaseDelayMs` / `retryMaxDelayMs`) | 2 s / höchstens 60 s je Stufe, `Retry-After` hat Vorrang | – |
| Timeout je API-Aufruf (`requestTimeoutMs`) | 10 Minuten | zählt als wiederholbarer Fehler (`timeout`) |

Zusätzlich gilt wie für jeden Lauf das Zeitlimit des Runners (`jobTimeoutMinutes`, Standard 90): Danach stoppt der Runner den Container
und meldet einen Fehlschlag. Das Arbeiter-Limit von 80 Minuten liegt bewusst darunter, damit der Arbeiter selbst sauber endet.

**In der Config einstellen** (`openai.limits`, alle Angaben optional; fehlt eine, gilt der Standard):

```json
"openai": {
  "models": ["gpt-6.2-sol"], "defaultModel": "gpt-6.2-sol",
  "limits": { "maxSteps": 150, "maxDurationMinutes": 60, "toolTimeoutMinutes": 10,
              "maxToolOutputChars": 20000, "maxTotalTokens": 3000000, "maxRetries": 4 }
}
```

- Alle Werte sind ganze Zahlen ≥ 1 (`maxRetries` ≥ 0; 0 = keine Wiederholung). Unbekannte Schlüssel sind ein Fehler.
- `maxDurationMinutes` (bzw. der Standard 80) muss **kleiner** als `jobTimeoutMinutes` sein; `toolTimeoutMinutes` darf nicht größer als die
  Laufzeit sein.
- Ungültige Werte: Der Runner startet keinen OpenAI-Lauf, sondern schreibt einen Fehlerkommentar (wie bei einer abgelehnten Anbieterwahl).
  Claude-Läufe sind nicht betroffen.
- Weitergabe: Der Runner setzt im OpenAI-Container die nicht-geheime Variable `OPENAI_LIMITS` (JSON, nur gesetzte Werte);
  `image/entrypoint.sh` übersetzt sie mit `jq` in die Optionen `--max-steps`, `--max-duration-s`, `--tool-timeout-s`, `--max-tool-output`,
  `--max-tokens`, `--max-retries` und bricht bei ungültigem Inhalt vor dem Start ab (Exit-Code 3, Meldung in `openai.err`).
- Backoff und Timeout je API-Aufruf bleiben fest (nur als Arbeiter-Option `--request-timeout-s`).

Welche Fehler wiederholt werden und welche nicht:
[providers.md – Fehlerarten](providers.md#fehlerarten-errorkind). Ohne Kaskade gibt es keinen automatischen Anbieterwechsel.
Mit [Zugangs-Kaskade](#zugangs-kaskade) kann bei Erschöpfung ein anderer Anbieter übernehmen; gewöhnliche Fehler lösen keinen Wechsel aus.

Die Grenzen begrenzen einen **Lauf**, nicht den ganzen Auftrag und nicht die Rechnung. Ein hartes Ausgabenlimit setzt man bei OpenAI
selbst (Projekt- bzw. Organisationslimit). Wird es erreicht, wechselt die Kaskade zum nächsten verfügbaren Zugang. Ohne Kaskade
oder ohne verfügbaren Zugang pausiert der Auftrag (siehe [Pause](#pause-bei-budgetfehlern-und-fortsetzung)).

## Kosten und Verbrauch

Jeder Lauf weist Anbieter, angefordertes und gemeldetes Modell und die Tokens aus (`metrics.jsonl`, `runs/*.json`). Auswertung je Anbieter:

```bash
factory-stats            # alles
factory-stats --tage 7   # letzte Woche
factory-stats --json     # maschinenlesbar, Feld "anbieter"
```

Zwei Arten von Beträgen, die nie vermischt werden:

- **Gemeldete Kosten (`costUsd`)**: nur, was der Anbieter selbst meldet. OpenAI meldet über die Responses API keine Kosten, daher ist
  `costUsd` bei OpenAI-Läufen immer `null` (unbekannt, nicht 0). **Verbindlich ist die Abrechnung im OpenAI-Konto.**
- **Schätzung (`costEstimateUsd`)**: nur, wenn du in der Config eine Preistabelle (`pricing`) pflegst, jeder Eintrag mit `source`
  (URL der offiziellen Preisseite) und `date`. Einträge ohne Quelle oder Datum werden ignoriert. Im Code stehen keine Preise, und diese
  Anleitung nennt bewusst keine: Werte nur aus der offiziellen Preisseite übernehmen, mit Abrufdatum.

```json
"pricing": {
  "<modell>": { "inputPerMTok": <USD>, "cachedInputPerMTok": <USD>, "outputPerMTok": <USD>,
                "source": "<URL der offiziellen Preisseite>", "date": "<JJJJ-MM-TT>" }
}
```

Fehlende Tokenangaben bleiben `null`; Summen mit Lücken erscheinen als „mind. …“ bzw. „unvollständig“. Einzelheiten:
[providers.md – Verbrauchsausweis](providers.md#verbrauchsausweis).

## Abbruch eines laufenden Auftrags

Wie bei Claude: im Issue das Label `factory` entfernen **oder** das Issue schließen. In der nächsten Runde (`pollSeconds`, Standard 60 s)
stoppt der Runner den Container (`docker kill`, dann `docker rm -f`) und protokolliert `job:stopped` im Runner-Log
(`journalctl -u software-factory`). Mit dem Container endet auch der Arbeiter; es gehen keine weiteren Aufrufe an OpenAI.
Ein so abgebrochener Lauf wird nicht ausgewertet (kein Ergebniskommentar, keine Metrikzeile).

Wird das Label später wieder gesetzt bzw. das Issue wieder geöffnet, behandelt der Runner den abgebrochenen Lauf wie einen verlorenen
Lauf (einmal automatisch neu starten, danach Status „Fehlgeschlagen“). Die festgehaltene Anbieterwahl gilt weiter.

## Pause bei Budgetfehlern und Fortsetzung

Meldet OpenAI, dass Guthaben oder Ausgabenlimit erschöpft ist (`errorKind: budget`, z. B. `insufficient_quota`,
`project_spend_limit_exceeded`), wird der Auftrag ohne Kaskade **pausiert**, nicht „Fehlgeschlagen“. Mit [Zugangs-Kaskade](#zugangs-kaskade)
startet dieselbe Phase mit dem nächsten verfügbaren Zugang neu; erst wenn keiner verfügbar ist, pausiert der Auftrag.
Eine Pause setzt das Label `factory:paused`, die Board-Spalte „Pausiert“ und den Kommentar „Auftrag pausiert“. Danach passiert
nichts automatisch – kein Anbieterwechsel, keine Wiederholung, auch gewöhnliche Kommentare lösen nichts aus.

Fortsetzen:

1. Guthaben bzw. Limit klären. Mit Kaskade eine Budgetmarke nach dem Aufladen löschen; eine Limitmarke läuft von selbst ab.
2. Als berechtigte Person einen Kommentar mit dieser eigenen Zeile schreiben:

   ```
   factory-resume
   ```

3. Die Factory protokolliert die Fortsetzung (wer, wann, welche Phase) und setzt dieselbe Phase fort: ohne Kaskade mit demselben Anbieter
   und Modell, mit Kaskade mit einem wieder verfügbaren Zugang.

Ein Abbruch durch das Zeitlimit des Runners pausiert nie, sondern ist ein Fehlschlag. Einzelheiten:
[providers.md – Pausierte Aufträge](providers.md#pausierte-aufträge).

## Rollout (manuell, versionsgebunden)

Der Rollout ist an einen geprüften Commit gebunden (`<COMMIT>` = SHA oder Tag des freigegebenen Stands, z. B. der Merge-Commit des PRs).
Nicht `factory-rollout` verwenden: Das zieht per `git pull` den jeweils neuesten Stand und startet sofort neu. Erst die Version ausrollen
(OpenAI bleibt dabei aus), dann getrennt und erst nach geprüfter Freigabe OpenAI aktivieren.

**A. Version ausrollen (OpenAI bleibt aus)**

1. Zeitpunkt wählen, zu dem keine Aufträge laufen (`docker ps`: keine Job-Container `sf-<repo>-<issue>` und kein `sf-improve`).
2. Vorigen Stand notieren (für den Rückweg):
   ```bash
   cd /opt/software-factory && git rev-parse HEAD   # → <VORIGER-COMMIT>
   ```
3. Freigegebenen Stand holen und prüfen:
   ```bash
   git fetch origin && git checkout <COMMIT>
   git log -1 --format='%H %s'
   ```
4. Job-Image neu bauen:
   ```bash
   docker build --build-arg FACTORY_REVISION=$(git rev-parse HEAD) -t software-factory-job:latest -f image/Dockerfile .
   ```
   Danach **Pflicht: Lesbarkeitsprüfung als pwuser** (Anlass: Plattenrechte 600/700 im Arbeitsbaum, Git zeigt nur das x-Bit). Auf dem Server prüfst du das gebaute Image direkt mit `docker run`: ohne Netz, schreibgeschützt, ohne Capabilities, als `pwuser`. Die Probe ist dieselbe wie im Check `nichts-unlesbar-fuer-pwuser` der Prüfdatei `checks/51.json`, der zweite Aufruf entspricht `factory-report-unbekannter-stand`. Der Studio-Prüfweg (`scripts/studio-image-check.sh`) gilt hier nicht: Er braucht den Docker-Kontext des Mac Studio und ein `linux/arm64`-Abbild und wird auf dem Server nie grün ([Anlass und Einzelheiten](studio-image-check.md#pflicht-nach-jedem-image-bau-lesbarkeit-als-pwuser)).
   ```bash
   PROBE=$(cat <<'EOF'
   bad=$(LC_ALL=C find "$@" \( ! -readable -o -type d ! -executable \) -print 2>&1); rc=$?; if [ "$rc" -ne 0 ] || [ -n "$bad" ]; then printf 'Unlesbar für Nutzer %s:\n%s\n' "$(id -un)" "$bad"; exit 1; fi; echo "Alles lesbar für Nutzer $(id -un) unter: $*"
   EOF
   )
   docker run --rm --network none --read-only --cap-drop ALL --user pwuser --entrypoint bash software-factory-job:latest -c "$PROBE" lesbarkeit /factory /usr/local/bin; echo "Exit $?"
   docker run --rm --network none --read-only --cap-drop ALL --user pwuser --entrypoint /usr/bin/env software-factory-job:latest -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp LC_ALL=C /usr/local/bin/factory-report unbekannt "Lesbarkeitsprobe ohne Netz und ohne gh-Zugang"; echo "Exit $?"
   ```
   Erwartet: Der erste Aufruf gibt „Alles lesbar für Nutzer pwuser unter: /factory /usr/local/bin“ und `Exit 0` aus, der zweite „Unbekannter Stand 'unbekannt'. …“ und `Exit 2`. Alles andere ist Rot, etwa „Unlesbar für Nutzer pwuser:“ mit Pfaden, `Permission denied` oder ein anderer Exit-Code. Bei Rot nicht ausrollen: Runner nicht neu starten, [Rückweg](#2-version-zurück).
5. Zugangstrennung im echten Image prüfen (als root, synthetischer Schlüssel, lokaler API-Nachbau, kein Netz zu OpenAI):
   ```bash
   image/zugangstrennung-pruefen.sh
   ```
   Erwartet: alle Tests grün, **keiner übersprungen**. Schlägt etwas fehl: nicht weitermachen, [Rückweg](#2-version-zurück).
6. Config prüfen: Fehlen `openai.models` bzw. `/etc/software-factory/openai.key`, ist OpenAI aus und alles läuft mit Claude wie bisher.
   `setup.sh` überschreibt eine bestehende Config nicht.
7. Runner neu starten: `systemctl restart software-factory`, dann `journalctl -u software-factory -n 50` auf `runner:started` prüfen.
8. Einen gewöhnlichen Claude-Auftrag durchlaufen lassen und prüfen, dass er sich wie vorher verhält.

**B. OpenAI aktivieren (erst nach geprüfter Freigabe)**

1. Modelle gegen die offizielle Modellübersicht prüfen, [Allowlist](#modell-allowlist) in `/etc/software-factory/config.json` eintragen.
2. [Schlüsseldatei](#zugang-die-schlüsseldatei) anlegen.
3. Bei OpenAI ein niedriges Ausgabenlimit setzen (siehe [Pilot](#kleiner-pilot)).
4. Kein Neustart nötig: Config und Schlüsseldatei werden vor jedem Start neu gelesen.

## Kleiner Pilot

1. Ein eigenes Test-Issue in einem Test-Repo (nicht in einem Produktivprojekt), kleine, klar prüfbare Aufgabe, mit
   `factory-provider: openai` (und ggf. `factory-model: …`).
2. Kleines Budget: im OpenAI-Konto ein niedriges Ausgabenlimit für das Projekt des Schlüssels setzen. Erreicht der Pilot es, pausiert der
   Auftrag – das prüft gleich die Pause.
3. Beobachten:
   - Bestätigungskommentar „Anbieter festgelegt“ mit `provider=openai model=…`
   - Board-Status durch Prüfung → Bau → Abnahme → Review wie bei Claude, PR mit Checks
   - `journalctl -u software-factory -f` (Start, `job:finished`)
   - `factory-stats --tage 1` (Anbieter `openai`, Tokens) und die Abrechnung im OpenAI-Konto
   - Issue-Kommentare, Runs-Datei und Log enthalten keinen Schlüssel
4. Optional den Abbruch üben: Label `factory` während eines Laufs entfernen.
5. Erst nach einem sauberen Pilot weitere Aufträge mit OpenAI starten.

## Rückweg

### 1. OpenAI-Auswahl deaktivieren (ohne Versionswechsel)

Ist die [Zugangs-Kaskade](#zugangs-kaskade) aktiv, zuerst den OpenAI-Eintrag aus `access.cascade` entfernen (bei einer Kaskade
mit nur einem Eintrag stattdessen `access.cascade` entfernen). Für den Betrieb ohne Kaskade gilt:

Eins von beiden reicht, beides ist am sichersten:

- In der Config `openai.models` leeren (`[]`) oder den Block `openai` entfernen.
- Schlüsseldatei entfernen: `sudo rm /etc/software-factory/openai.key`.

Wirkung ab der nächsten Runde, ohne Neustart: Neue OpenAI-Auswahlen werden mit Fehlerkommentar abgelehnt. **Auch begonnene
OpenAI-Aufträge** starten keinen weiteren Lauf mehr (die festgehaltene Auswahl wird bei jedem Start neu geprüft), sondern gehen auf
„Fehlgeschlagen“ – sie wechseln nie still auf Claude. Laufende Container laufen bis zum Ende ihres Laufs weiter; sofort stoppen:
[Abbruch](#abbruch-eines-laufenden-auftrags). Claude-Aufträge sind nicht betroffen.

### 2. Version zurück

1. Zuerst OpenAI deaktivieren (oben) und offene OpenAI-Aufträge abschließen oder abbrechen. Grund: Eine ältere Version ohne
   Anbieterwahl kennt den Bestätigungskommentar nicht und würde einen offenen OpenAI-Auftrag mit Claude weiterführen.
2. Warten, bis keine Aufträge laufen.
3. ```bash
   cd /opt/software-factory && git checkout <VORIGER-COMMIT>
   docker build --build-arg FACTORY_REVISION=$(git rev-parse HEAD) -t software-factory-job:latest -f image/Dockerfile .
   ```
   Auch hier vor dem Neustart **Pflicht: Lesbarkeitsprüfung als pwuser,** mit denselben zwei Aufrufen wie in Schritt A.4. Sie hängen nicht vom ausgecheckten Stand ab: Die Probe steht hier im Text (wie in `checks/51.json` auf `main`), eine Prüfdatei aus `<VORIGER-COMMIT>` braucht es nicht, dort fehlt `checks/51.json` womöglich. Einzelheiten: [Anleitung](studio-image-check.md#pflicht-nach-jedem-image-bau-lesbarkeit-als-pwuser).
   ```bash
   PROBE=$(cat <<'EOF'
   bad=$(LC_ALL=C find "$@" \( ! -readable -o -type d ! -executable \) -print 2>&1); rc=$?; if [ "$rc" -ne 0 ] || [ -n "$bad" ]; then printf 'Unlesbar für Nutzer %s:\n%s\n' "$(id -un)" "$bad"; exit 1; fi; echo "Alles lesbar für Nutzer $(id -un) unter: $*"
   EOF
   )
   docker run --rm --network none --read-only --cap-drop ALL --user pwuser --entrypoint bash software-factory-job:latest -c "$PROBE" lesbarkeit /factory /usr/local/bin; echo "Exit $?"
   docker run --rm --network none --read-only --cap-drop ALL --user pwuser --entrypoint /usr/bin/env software-factory-job:latest -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp LC_ALL=C /usr/local/bin/factory-report unbekannt "Lesbarkeitsprobe ohne Netz und ohne gh-Zugang"; echo "Exit $?"
   ```
   Erwartet: Der erste Aufruf gibt „Alles lesbar für Nutzer pwuser unter: /factory /usr/local/bin“ und `Exit 0` aus, der zweite „Unbekannter Stand 'unbekannt'. …“ und `Exit 2`. Alles andere ist Rot, etwa „Unlesbar für Nutzer pwuser:“ mit Pfaden, `Permission denied` oder ein anderer Exit-Code. Bei Rot nicht ausrollen: Rechte im Arbeitsbaum auf den Git-Stand setzen, neu bauen und erneut prüfen.

   Wer das Image stattdessen auf dem Mac Studio mit dem Studio-Prüfweg prüft (Beleg mit `result.json`): Das Skript nimmt nur eine eingecheckte, unveränderte Prüfdatei aus seinem eigenen Repo an. Eine per `git show main:checks/51.json` herausgeschriebene Kopie lehnt es ab (liegt nicht im Repo bzw. ist nicht von git verfolgt). Deshalb Skript und Prüfdatei aus einem separaten Checkout von `main` nehmen, während der Arbeitsbaum auf `<VORIGER-COMMIT>` steht:
   ```bash
   TMP=$(mktemp -d)
   git worktree add --detach "$TMP/main" main
   REF="software-factory-job@$(docker --context colima-factory image inspect software-factory-job:latest --format '{{.Id}}')"
   OUT="$TMP/image-check"
   bash "$TMP/main/scripts/studio-image-check.sh" "$REF" "$TMP/main/checks/51.json" "$OUT"; echo "Exit $?"
   git worktree remove "$TMP/main"
   ```
   Erwartet: `Exit 0` und `"result": "pass"` in `$OUT/result.json`. Erst wenn die Prüfung grün ist (VPS-Aufrufe oben bzw. Studio-Prüfweg):
   ```bash
   systemctl restart software-factory
   ```
4. Danach wieder auf den Branch wechseln, sobald ein neuer Stand freigegeben ist (`git checkout main`); `factory-rollout` braucht einen Branch.

## Architekturentscheidungen

- **Anbietervertrag statt Sonderfall.** Der Runner kennt nur einen Vertrag (`runner/provider.ts`); Claude und OpenAI sind Adapter.
  Ohne Kaskade und ohne Anbieterangabe bleibt der Claude-Weg unverändert (Regressionstests). Siehe [providers.md – Der Vertrag](providers.md#der-vertrag).
- **Auswahl je Auftrag, ausdrücklich und festgehalten.** Nur berechtigte Personen, nur vor dem ersten Lauf, festgehalten im
  Bestätigungskommentar. Diese Wahl bindet den Auftrag dauerhaft nur ohne Kaskade; mit Kaskade hat sie beim Erststart Vorrang,
  bei Erschöpfung kann ein anderer Zugang übernehmen.
- **Eigener, schlanker OpenAI-Arbeiter** im Job-Image (`image/openai-worker/`, nur `fetch` gegen die Responses API, keine npm-Abhängigkeiten),
  mit festen Grenzen und benannten Abbruchgründen.
- **Technische Zugangstrennung:** Schlüssel in einer 0600-Datei, nur im API-Prozess, Werkzeuge als eigener Nutzer ohne Schlüssel.
- **Budgetfehler wechseln mit Kaskade** zum nächsten verfügbaren Zugang; ohne Kaskade oder ohne Ersatz pausiert der Auftrag.
  Aus der Pause geht es nur ausdrücklich (`factory-resume`) und protokolliert weiter.
- **Ehrlicher Kostenausweis:** gemeldete Kosten und Schätzung getrennt, unbekannt bleibt `null`, keine Preise im Code.
- **Allowlist ohne Code-Voreinstellung:** OpenAI ist aus, bis der Betreiber Modelle und Schlüssel einträgt.

## Verbleibende Grenzen

- Restrisiken der Zugangstrennung (u. a. `GH_TOKEN` im Werkzeugbereich, root im Container für den API-Prozess, `docker inspect` auf dem
  Host, Kernel-/Container-Ausbruch): [providers.md – Zugangstrennung und Restrisiken](providers.md#zugangstrennung-und-restrisiken).
- Die UID-Trennung ist nur als root prüfbar und wird in den normalen Tests übersprungen; deshalb `image/zugangstrennung-pruefen.sh` vor jedem Rollout.
- OpenAI-Kosten sind nur über die Abrechnung im OpenAI-Konto verbindlich; die Factory schätzt höchstens mit einer selbst gepflegten Preistabelle.
- Die Grenzen gelten je Lauf (nicht je Auftrag); einstellbar über `openai.limits`, eine Änderung gilt ab dem nächsten Lauf.
- Modellnamen und Fehlercodes stammen aus der OpenAI-Doku mit Stand 06.12.2026 und können sich ändern.
- Der Verbesserungs-Lauf bleibt am bisherigen Claude-Umgebungszugang. Ohne Kaskade braucht auch der Runner-Start diesen Zugang.

## Zugangs-Kaskade

Ohne `access.cascade` gilt der oben beschriebene OpenAI-Betrieb ohne automatischen Wechsel. Mit Kaskade ist OpenAI nach den beiden
Anthropic-API-Zugängen und vor dem Claude-Abo an der Reihe. `factory-provider: openai` zieht OpenAI für den Erststart vor; bei
Guthabenerschöpfung wechselt auch dieser Auftrag in die Kaskade. Konfiguration und Dateirechte: [providers.md](providers.md#zugangs-kaskade).

**Probe nach einem vom Eigentümer freigegebenen Deploy:** Auf dem Runner-Host mit der `FACTORY_CONFIG` und den Rechten des Dienstes
arbeiten. Die Marken gelten für alle Aufträge; die Probe daher in einem geeigneten Betriebsfenster durchführen.

```bash
bun scripts/factory-access.ts list
bun scripts/factory-access.ts mark anthropic-key-1
bun scripts/factory-access.ts mark anthropic-key-2
bun scripts/factory-access.ts mark claude-oauth
```

Einen kleinen Probeauftrag **ohne** `factory-provider:` einstellen. Als Beleg den `software-factory:access`-Kommentar (Claude-API-Zugänge
übersprungen, OpenAI gestartet) und den Status `done` nach dem üblichen, manuellen Abschluss des Probe-PRs festhalten.
Anschließend nur die für diese Probe gesetzten Marken mit `bun scripts/factory-access.ts mark <id> --clear` löschen und mit `list` kontrollieren.
Bei einem echten Budgetfehler erst aufladen und dann die Marke löschen. War der Auftrag schon pausiert, ist zusätzlich `factory-resume` nötig.

**Rückweg:** `access.cascade` entfernen und die geänderte Runner-Konfiguration aktivieren. Ohne Kaskade gilt wieder `openaiKeyFile`
für OpenAI und die bisherige Anbieterwahl; das Markenjournal wird nicht mehr ausgewertet.

## Erweiterbarkeit: späterer selbst gehosteter Anbieter

Ein dritter Anbieter (z. B. ein selbst gehostetes Modell) wird wie OpenAI als Adapter ergänzt: neue Kennung in `ProviderId`, Adapter in
`runner/provider.ts`, ein Weg im Job-Image, der ein lesbares Ergebnis hinterlässt, und Tests ohne Netz
(Schritte: [providers.md – Einen Anbieter ergänzen](providers.md#einen-anbieter-ergänzen)). Der OpenAI-Arbeiter hat bereits eine
konfigurierbare Basis-URL; im Betrieb ist sie heute fest auf die OpenAI-API gesetzt.

Ein GPU-Server bei Hostinger ist nur als **spätere dritte Reserve** für den Fall erschöpfter Claude- und OpenAI-Budgets vorgesehen.
Er ist **nicht gebucht und nicht angebunden**. Eine spätere Anbindung ändert den Betrieb ohne `access.cascade` nicht: Bei Budgetfehlern
pausiert der Auftrag, und ein anderer Anbieter wird nur ausdrücklich für einen neuen Auftrag gewählt.
