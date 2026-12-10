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
- **Meldung:** Beim Aufgeben genau ein Protokolleintrag `preview:aufgegeben` mit `repo`, `issue`, `sha`, `versuche`, `exitCode` und `oomKilled`. Der bestehende Vorschau-Kommentar im PR (Marke `<!-- software-factory:preview -->`) wird auf „Vorschau konnte nicht starten (Exitcode …, nach N Versuchen). Kein weiterer Versuch bis zum nächsten Commit.“ geändert; es entsteht kein neuer Kommentar. Der Text enthält nur Exitcode, gegebenenfalls „Speichergrenze erreicht“ (OOM) und die Phase, keine Logs oder Umgebungswerte.
- **Phase:** `image/preview.sh` schreibt `install` bzw. `start` nach `/factory-status/phase` (auf dem Server `<dataDir>/previews/<container>/status/phase`). Der Runner liest nur diese beiden Werte; fehlt die Marke (z. B. älteres Image), entfällt die Phase im Text.
- **Zurücksetzen:** Ein neuer PR-Head-SHA (neuer Commit) oder eine andere PR-Nummer setzt den Zähler automatisch zurück. Hat das Issue in der Review-Phase keinen offenen PR mehr oder ist es erledigt, wird der Zustand gelöscht; ein später geöffneter PR beginnt bei null. Sonst setzt nichts den Zähler zurück, auch kein Runner-Neustart.

### Zustandsdatei

Je Issue eine JSON-Datei unter `<dataDir>/state/` (Standard `/var/lib/software-factory/state/`):

```text
<owner>__<repo>__<issue>.preview.json   (Schreibweise wie in der Konfiguration, z. B. Budricks__hausverwaltung__451.preview.json)
{"pr":156,"sha":"<head-sha>","counted":["<container-id>","<container-id>"],"gaveUp":true,"last":{"exitCode":1,"oomKilled":false,"phase":"Start"}}
```

Sie wird nur vom Runner geschrieben (atomar über eine `.tmp`-Datei) und braucht zum Lesen keinen GitHub-Zugriff.

**Von Hand neu versuchen, ohne neuen Commit:** die Datei löschen, z. B.

```bash
sudo rm /var/lib/software-factory/state/Budricks__hausverwaltung__451.preview.json
```

Beim nächsten Abgleich zählt der Runner wieder von null. Ist der beendete Container noch vorhanden (innerhalb der 30-Minuten-Pause), wird er dabei erneut als Versuch 1 gezählt. Den Runner dafür nicht anhalten; Konfiguration und laufende Container bleiben unberührt.
