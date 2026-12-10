# Studio-Testvorschau: PR156 und Exit 137 (historisch, vor dem Merge)

Für den gemergten PR156 gilt der [separate Studio-Bereitstellungsweg](studio-pr156.md), nicht der Slot-Link aus diesem Befund.

**Stand des Bau-Laufs #32:** GitHub meldet für `Budricks/entscheidungs-eingang` PR156 (`factory/155`) den erwarteten Head `174f27ddf9eb3c27a714dac4a3f5b1e5e4197a19`. Die Factory-Setup-Datei dieses Commits sieht `npm ci` und anschließend `npm run build && npm run start:demo` vor. Der Job hat weder Docker-CLI bzw. Docker-Socket noch Studio-/VM-Journalzugriff; der direkte HTTP-Aufruf auf `http://100.109.30.50:4001/` lieferte keine HTTP-Antwort (curl 7). Das belegt keine Nichterreichbarkeit aus dem Studio-Netz. `:4001` ist die bisherige Adresse, kein Startnachweis und keine garantierte Slotnummer.

## Befund sichern, bevor der Container ersetzt wird

Auf Studio gegen den bestehenden Preview-Daemon, Kernelbefunde **in dessen Linux-VM**, nicht im Factory-Job erheben. Nur den Zielcontainer und das Zeitfenster des Fehlers untersuchen. Keine vollständigen Inspects, Umgebungsdumps, Konfigurationsdateien oder ungesichteten Logs weitergeben.

```bash
preview=sf-preview-budricks-entscheidungs-eingang-155
docker ps -a --filter label=sf.preview=1 \
  --format '{{.Names}} {{.State}} {{.Label "sf.slot"}}'
docker inspect --format 'id={{.Id}} sha={{index .Config.Labels "sf.sha"}} slot={{index .Config.Labels "sf.slot"}} memory={{.HostConfig.Memory}} status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} start={{.State.StartedAt}} ende={{.State.FinishedAt}}' "$preview"
```

- Docker-Events für genau diese **Container-ID** und das Zeitfenster um `FinishedAt` abrufen: `docker events --since "$von" --until "$bis" --filter "container=$id" --format '{{.TimeNano}} {{.Action}} {{index .Actor.Attributes "signal"}}'`. Auf `oom`, `kill`, `die`, `stop` und deren Reihenfolge achten. Alte Events können fehlen.
- Im selben Fenster das Kerneljournal der Docker-VM nach OOM-/Killed-Process-Meldungen und das Daemon-/Runner-Journal nach Kill, Restart oder Preview-Wechsel prüfen. Beim Runner genügen die passenden `preview:*`-Einträge für Repo/Issue 155; bei der App nur die letzte erreichte Startphase festhalten, keine rohen Ausgaben publizieren. Einen etwaigen VM-Neustart mit dem VM-/Host-Protokoll abgleichen.
- Bei einem autorisierten Wiederholungsversuch die Docker-Events vor dem Start mitschneiden. Solange der Prozess läuft, in der VM seine cgroup über die Container-PID (`docker inspect --format '{{.State.Pid}}' "$preview"` und `/proc/<PID>/cgroup`) zuordnen. Bei cgroup v2 `memory.events` (`oom`, `oom_kill`) und, sofern vorhanden, `memory.peak` mit Zeitstempel erfassen, bevor die cgroup verschwindet; fehlende oder unveränderte Zähler nicht als Beweis für einen externen Kill werten.
- Laut Ausgangsbefund fällt der erste Fehler (`137`, `OOMKilled=true`, 1500m) mit einem Docker-seitig erkannten OOM zusammen. Beim zweiten (`137`, `OOMKilled=false`, 4g) meldet Docker **keinen Container-OOM**. Das unterscheidet weder einen Kill von außen noch einen VM-/Host-OOM zuverlässig; auch ein Exitcode allein beweist nicht, wer einen Prozess beendet hat. Erst korrelierte Events, Prozess-/Kernelbefunde oder Runner-Einträge begründen eine gezielte Korrektur. Falls Nachweise fehlen, Ursache offen lassen und beim nächsten autorisierten Versuch die Erfassung vorher starten. Speicher nicht auf Verdacht erhöhen.

## Separater Freigabepunkt und Test auf Studio

Der vorgeschlagene Runner-Code reserviert für `exited`-Container keinen Slot mehr und hält einen beendeten Container desselben SHA 30 Minuten als Diagnosebeleg vor. Neue SHA und geschlossene PRs umgehen diese Pause. Der Runner prüft zudem vor dem App-Start, ob der Checkout wirklich dem PR-Head entspricht. Der Patch wurde hier **nicht** auf Studio ausgerollt. Vor einem Rollout separat freigeben: Der Runner verwaltet alle Factory-Previews, und der erste Abgleich nach einem Runner-Neustart setzt wie bisher den gemeinsamen Caddy neu auf.

Für den Host-Test den vorhandenen Factory-Pfad verwenden. Keine laufenden fremden Container stoppen; keine echten Daten, Adapterzugänge, Cron- oder Versandkonfiguration in die Demo einbringen. Keinen direkten App-Port veröffentlichen. Ohne HTTPS darf der Preview-Login nur über den autorisierten privaten Zugang verwendet werden.

1. Am Zielcontainer `git -C /app rev-parse HEAD` (per `docker exec`) mit dem oben genannten PR-Head **und** dem Container-Label abgleichen. `preview:started` bedeutet lediglich, dass Docker den Container angenommen hat; zusätzlich den laufenden App-Prozess und die tatsächlich bediente synthetische Demo nachweisen.
2. Den Port aus der aktuellen Slotnummer (`4000 + Slot`) ermitteln und mit dem aktualisierten PR-Kommentar vergleichen. Der Runner zieht den Link beim nächsten erfolgreichen Kommentarabgleich zurück, wenn kein passender Container läuft oder der Proxy-Abgleich fehlschlägt. Erst nach erfolgreichem Proxy-Abgleich veröffentlicht er wieder einen Link. Gespeicherte Direktlinks können auf einen neu belegten Slot zeigen. Ohne Zugangsdaten muss der Proxy `401` mit Basic-Auth-Challenge liefern; der direkte App-Port (`5000 + Slot`) darf vom vorgesehenen Client aus nicht erreichbar sein. Mit dem vorhandenen Zugang über den vorgesehenen privaten/HTTPS-Weg prüfen, dass die erwartete Demo bedient wird (ggf. zusätzlich App-Login). Nur Status, Demo-Nachweis ohne Zugangswerte, tatsächliche Adresse und Startzeit dokumentieren. Ein `502`, eine Anmeldeseite allein oder ein fehlender Listener genügt nicht.
3. Demo-Startpfad und synthetische Daten bestätigen; keine echten Adapter-, Versand- oder Cronaktionen zum Test auslösen. Keine vollständige A2–A7-Suite wiederholen.

## Versuchsgrenze für abstürzende Vorschauen (#45)

Eine Vorschau, deren App-Container immer wieder endet, wird nicht mehr endlos neu gestartet.

- **Grenze:** Je Repo, Issue und PR-Head-SHA höchstens **2** Startversuche, die mit einem beendeten Container (`exited`, beliebiger Exitcode) enden. Jeder beendete Container zählt genau einmal (gemerkt über seine Container-ID), auch wenn er über mehrere Abgleiche oder einen Runner-Neustart sichtbar bleibt. Zwischen Versuch 1 und 2 gilt die bestehende 30-Minuten-Pause. Danach startet der Runner für diesen SHA keinen App-Container mehr; der beendete Container wird wie bisher nach der Pause entfernt. Eine aufgegebene Vorschau belegt keinen Slot.
- **Meldung:** Beim Aufgeben genau ein Protokolleintrag `preview:aufgegeben` mit `repo`, `issue`, `sha`, `versuche`, `exitCode` und `oomKilled`. Der bestehende Vorschau-Kommentar im PR (Marke `<!-- software-factory:preview -->`) wird auf „Vorschau konnte nicht starten (Exitcode …, nach N Versuchen). Kein weiterer Versuch bis zum nächsten Commit.“ geändert. Gibt es noch keinen Vorschau-Kommentar, wird genau einer mit diesem Text angelegt; weitere Abgleiche legen keinen zweiten an und ändern ihn bei gleichem Text nicht. Scheitert das Anlegen oder Ändern (gh-Fehler, Protokoll `preview:notice-error`), holt der nächste Abgleich es nach; `preview:aufgegeben` bleibt trotzdem einmalig. Erst nach erfolgreichem Kommentar steht `"notified": true` in der Zustandsdatei. Der Text enthält nur Exitcode, gegebenenfalls „Speichergrenze erreicht“ (OOM) und die Phase, keine Logs oder Umgebungswerte.
- **Phase:** `image/preview.sh` schreibt `install` bzw. `start` nach `/factory-status/phase` (auf dem Server `<dataDir>/previews/<container>/status/phase`). Der Runner liest nur diese beiden Werte; fehlt die Marke (z. B. älteres Image), entfällt die Phase im Text.
- **Zurücksetzen:** Ein neuer PR-Head-SHA (neuer Commit) oder eine andere PR-Nummer setzt den Zähler automatisch zurück. Hat das Issue in der Review-Phase keinen offenen PR mehr oder ist es erledigt, wird der Zustand gelöscht; ein später geöffneter PR beginnt bei null. Sonst setzt nichts den Zähler zurück, auch kein Runner-Neustart.

## Ausdrücklich keine Vorschau: `preview: ""` oder `false` (#46)

Ein Projekt ohne Web-App (z. B. ein Python-Repo ohne `package.json`) erklärt in seiner `.factory/setup.json`:

```json
{ "preview": "" }
```

oder `{ "preview": false }`. Dann gilt:

- **Geprüft wird der PR-Head:** Der Runner klont wie bisher genau den abgefragten PR-Head-SHA (der Klon bricht ab, wenn der Checkout nicht passt), liest daraus `.factory/setup.json` und startet **vor** dem App-Start keinen App-Container. Das Klon-Verzeichnis wird sofort wieder gelöscht. Es entsteht kein Absturz und damit kein Versuch im Sinne der Versuchsgrenze.
- **Kommentar:** Der Vorschau-Kommentar im PR (Marke `<!-- software-factory:preview -->`) sagt „Für dieses Projekt ist keine Vorschau vorgesehen.“ Ein bestehender Kommentar (z. B. mit altem Link) wird aktualisiert, sonst wird einer angelegt. Scheitert das (gh-Fehler), holt der nächste Abgleich es ohne neuen Klon nach. Wahl Kommentar statt Schweigen: So sieht man im PR, warum es keinen Link gibt.
- **Protokoll:** einmal `preview:keine-vorschau` mit `repo`, `issue`, `pr`, `sha`. Der Inhalt der setup.json wird nie protokolliert.
- **Gemerkt je SHA:** Das Ergebnis steht als `"disabled": true` in der Zustandsdatei (siehe unten). Weitere Abgleiche für denselben PR und SHA klonen nicht erneut, legen nach erfolgreicher Meldung keinen Kommentar mehr an und ändern ihn bei gleichem Text nicht, auch nach einem Runner-Neustart. Der Zustand belegt keinen Slot.
- **Neuer Commit prüft erneut:** Setzt ein neuer SHA `preview` wieder auf einen Befehl oder entfernt den Schlüssel, startet die Vorschau normal.
- **Abwärtskompatibel:** Fehlt der Schlüssel oder die Datei, ist das JSON ungültig oder `preview` ein anderer Wert, bleibt es beim npm-Standard (`npm ci`, `npm run build && npm run start`). Nur genau `""` und `false` schalten ab.
- **Startskript:** Auch `image/preview.sh` fällt bei `""`/`false` nicht mehr auf den npm-Standard zurück, sondern endet ohne Installation und Start (Exitcode 0). Das greift nur, falls ein App-Container doch gestartet wird (z. B. älterer Runner).

### Zustandsdatei

Je Issue eine JSON-Datei unter `<dataDir>/state/` (Standard `/var/lib/software-factory/state/`):

```text
<owner>__<repo>__<issue>.preview.json   (Schreibweise wie in der Konfiguration, z. B. Budricks__hausverwaltung__451.preview.json)
{"pr":156,"sha":"<head-sha>","counted":["<container-id>","<container-id>"],"gaveUp":true,"last":{"exitCode":1,"oomKilled":false,"phase":"Start"}}
```

Bei „keine Vorschau vorgesehen“ zusätzlich `"disabled":true` (dann ohne gezählte Versuche). `"notified":true` heißt: Die Meldung (aufgegeben bzw. keine Vorschau) steht im PR-Kommentar; ein später von Hand gelöschter Kommentar wird für denselben SHA nicht neu angelegt. Löschen der Datei lässt den Runner die setup.json beim nächsten Abgleich erneut prüfen.

Sie wird nur vom Runner geschrieben (atomar über eine `.tmp`-Datei) und braucht zum Lesen keinen GitHub-Zugriff.

**Von Hand neu versuchen, ohne neuen Commit:** die Datei löschen, z. B.

```bash
sudo rm /var/lib/software-factory/state/Budricks__hausverwaltung__451.preview.json
```

Beim nächsten Abgleich zählt der Runner wieder von null. Ist der beendete Container noch vorhanden (innerhalb der 30-Minuten-Pause), wird er dabei erneut als Versuch 1 gezählt. Den Runner dafür nicht anhalten; Konfiguration und laufende Container bleiben unberührt.
