# Belastungsbericht: 2, 4 oder 8 Agent-Plätze

Stand: 2026-12-06 · Messung in #25 für Ticket #18 (Spec #4) · Rohdaten: [`belastungsbericht-messung.json`](belastungsbericht-messung.json)

> **Messgrenze.** Die Zahlen der Abschnitte 1–3 stammen aus einem Factory-Baucontainer. Die synthetischen
> Jobs liefen als getrennte Prozesse in **einem** Container. Der Nachweis mit acht getrennten Containern
> auf dem Betreiberhost ist offen. Diese Zahlen allein rechtfertigen keine Erhöhung von `maxParallel`.

## 1. Was gemessen wurde

Befehl (ein Aufruf für alle Stufen):

```sh
node --experimental-strip-types scripts/load-test.ts --levels 2,4,8 --out docs/belastungsbericht-messung.json
```

- Je Stufe werden **doppelt so viele Jobs wie Plätze** eingereiht (2 → 4 Jobs, 4 → 8, 8 → 16), verteilt reihum auf
  `Plätze/2 + 1` synthetische Repos. Welcher Job wann startet, entscheidet der echte Planer `plan()` aus
  `runner/scheduler.ts` (globales Limit = Stufe, `maxParallelPerRepo` = 2). Nach jedem Jobende wird neu geplant.
- Ein **Job** ist ein eigener Node-Prozess, Last `standard`:
  - 384 MiB Arbeitsspeicher wirklich beschrieben (Hauptprozess/Build-Stellvertreter),
  - 3 000 Dateien à 8 KiB schreiben und wieder lesen (Checkout/Build),
  - 30 000 × SHA-256 über 1 MiB (Testlauf, rein CPU),
  - **3 parallele Unterprozesse** als Stellvertreter für Unteragenten, je 192 MiB, halbe CPU-Arbeit, 750 Dateien.
- **Keine Netz- oder API-Aufrufe**, keine Produktionsdaten: Das Skript importiert keine Netzmodule; Jobs schreiben
  nur Zufallsdaten in ein frisches Temp-Verzeichnis, das danach gelöscht wird.
- Messung: Prozessbaum des Skripts alle 100 ms über `/proc/<pid>/stat` (RSS, Prozessanzahl), CPU-Zeit je Prozess
  (`process.cpuUsage`, von den Jobs gemeldet), Host-CPU aus `/proc/stat`, cgroup `cpu.stat`, `memory.current`,
  OOM aus cgroup `memory.events` (`oom_kill`), Task-Anzahl und -Grenze aus cgroup `pids.current` und `pids.max`.

## 2. Messumgebung

| Größe | Wert |
|---|---|
| CPU | 8 Kerne (`nproc` = 8), cgroup `cpu.max` = unbegrenzt |
| RAM (Kernel `MemTotal`) | 27,3 GiB |
| cgroup `memory.max` | 20 GiB, `memory.swap.max` = 0 (kein Swap) |
| cgroup `pids.max` | 4 096; `ulimit -u` unbegrenzt |
| Node / Kernel | v26.13.1 / 6.8.0-117-generic |
| Isolation | **ein** Container (Factory-Baucontainer), alle Jobs als Prozesse darin, kein Docker je Job |
| Nebenlast | Host wird geteilt (Load vor dem Lauf 4,97 / 5,90 / 3,58 zu Beginn), nicht kontrollierbar |

Die Tabelle zeigt einen frischen 2/4/8-Lauf im Baucontainer von #25; Nebenlast und CPU-Anteil können schwanken.

## 3. Ergebnisse je Stufe

| Stufe (Plätze) | 2 | 4 | 8 |
|---|---|---|---|
| Jobs (gesamt / fertig / Fehler) | 4 / 4 / 0 | 8 / 8 / 0 | 16 / 16 / 0 |
| OOM-Kills (cgroup) | 0 | 0 | 0 |
| Gesamtlaufzeit | 23,07 s | 36,30 s | 65,30 s |
| Durchsatz | 10,40 Jobs/min | 13,22 Jobs/min | 14,70 Jobs/min |
| Laufzeit je Job (Median) | 11,60 s | 17,89 s | 32,17 s |
| CPU-Zeit der Jobs gesamt | 107,15 CPU-s | 215,54 CPU-s | 432,67 CPU-s |
| genutzte Kerne (Ø) | 4,64 | 5,94 | 6,63 |
| Host-CPU belegt (Ø) | 74,82 % | 91,02 % | 98,87 % |
| RAM Prozessbaum Ø | 1,80 GiB | 3,99 GiB | 8,46 GiB |
| RAM Prozessbaum Spitze | 2,58 GiB | 5,15 GiB | 10,29 GiB |
| cgroup `memory.current` Spitze | 2,50 GiB | 4,85 GiB | 9,57 GiB |
| größter Einzelprozess (maxRSS) | 0,47 GiB | 0,47 GiB | 0,47 GiB |
| Jobprozesse Spitze | 8 | 16 | 32 |
| cgroup Tasks Spitze / Grenze | 77 / 4096 | 133 / 4096 | 245 / 4096 |
| Planer: höchstens gleichzeitig (gesamt / je Repo) | 2 / 1 | 4 / 2 | 8 / 2 |

Beobachtungen:

- **RAM wächst linear**: ≈ 1,3 GiB Spitze je synthetischem Job, unabhängig von der Stufe. Es gibt keinen
  Mengenrabatt – acht Jobs brauchen achtmal so viel.
- **CPU ist der Engpass, sobald die Kerne voll sind.** Ab Stufe 4 steigt der Durchsatz kaum noch (13,22 → 14,70 Jobs/min),
  die Laufzeit je Job aber stark (11,60 s → 32,17 s). Mehr Plätze machen hier nicht schneller, nur jeden Job langsamer.
- **Prozessgrenzen** wurden in dieser Messung nicht ausgeschöpft: 245 cgroup-Tasks einschließlich Threads bei einem Limit von 4 096.
- **Planer unter Last:** Globales Limit und Projektlimit wurden in jeder Stufe exakt eingehalten, alle Repos wurden
  reihum bedient (Startreihenfolge in den Rohdaten, `scheduler.startOrder`).

## 4. Tatsächliche Betriebsumgebung

Laut Betreiberangabe vom 06.12.2026 läuft die Factory auf einem **Mac Studio mit 64 GiB RAM und 16 CPU-Kernen**.
Das bestehende Colima-Profil **`factory`** meldete **8 vCPU und 29 365 805 056 Byte RAM (~27,35 GiB)**.
Andere Dienste und VMs laufen parallel. Diese Angaben beschreiben die Ausstattung, nicht die freie Reserve.
Eine spätere Betreiber-Leseprobe meldete macOS-Speicherdruck 1 (normal), 10 892 freie Seiten à 16 384 Byte
(~170 MiB), 1 859 986 inaktive und 1 437 243 dateigestützte Seiten. In der bereits laufenden VM waren laut
`MemAvailable` 25 577 336 KiB (~24,39 GiB) verfügbar, kein VM-Swap war eingerichtet, Memory PSI `full avg10` war
0,00 %. #155 lief wieder; deshalb wurde kein Lasttest gestartet. Diese Momentaufnahme belegt weder die aktuelle
Reserve noch, wie viel zusätzlicher physischer Mac-Speicher die laufende VM im Test belegen würde.

## 5. Folgerung

Produktiv bleibt es bei **zwei Plätzen**, ohne Änderung von Limits, Runner oder Anbieterbudgets. Die CPU war im
Baucontainer bei acht synthetischen Jobs nahezu ausgelastet. Die Einzelprozessmessung ist weder ein Nachweis für
getrennte Container noch eine Vorhersage für Agenten, große Projekt-Builds oder gleichzeitig laufende VMs.
Der nachfolgende Test liefert einen Lastnachweis für diese konkrete Testarbeit und Umgebung, keine automatische
Freigabe. Der Rückweg ist im [Scheduler-Dokument](scheduler.md) beschrieben.

## 6. Betreiberlauf: macOS + bestehendes Colima-Profil `factory`

**Nur im Betreiberkanal am Mac**, nie im Factory-Worker. Voraussetzungen: Node ≥ 23.6, Git, Docker-CLI, Colima,
vorhandenes Linux-Factory-Job-Image mit Bash ≥ 4.4, UID 1001, Node ≥ 23.6, Git, jq und mkfifo. Kein Pull, Build,
Install, neuer Colima-Start, Runner-Neustart oder Konfigurationswechsel. Image und finaler Checkout müssen
vertrauenswürdig und frei von eingebetteten Zugangsdaten sein. Den Test **nicht** in einem unsicheren oder nicht
beobachtbaren Betriebsfenster starten. Vorher im Betreiberkanal lesend prüfen, dass keine Factory-Aktivität oder
Image-Arbeit ansteht und dass eine unbeabsichtigte kurze Überlappung tolerierbar ist. Normale Jobs werden weder
angehalten noch gesperrt. Falls selbst ein kurzes Zeitfenster bis zum Erkennen und Abbruch nicht tolerierbar ist,
ist dieser Test am gemeinsamen Socket **nicht nachgewiesen**; dafür wäre ein separat vereinbartes isoliertes Fenster
mit garantierter Auftragsruhe nötig. Die Option `--isolated-window` bestätigt diese Betreiberprüfung, nicht eine
technische Sperre des Runners.

**Separate Speicherentscheidung für das Testfenster:** `Pages free` ist nur die Freiliste, kein Gegenstück zu
Linux `MemAvailable`. Inaktive und dateigestützte Seiten können sich überschneiden und sind nicht garantiert
freigebbar. Auch normaler macOS-Druck quantifiziert weder freie Reserve noch die zusätzliche physische Belegung
bereits bereitgestellter VM-Kapazität. Deshalb wird das Gastbudget nicht ein zweites Mal auf dem Mac verlangt;
reclaimbare Seiten und eine angenommene VM-Residency werden aber auch nicht als Hostreserve gutgeschrieben.

Mit diesen Messquellen bleibt die **Hostreserve in Byte unbekannt**. Vor jeder Betreiber-Ausführung separat
entscheiden: Entweder ein begrenztes, durchgehend beobachtetes Testfenster trotz nicht quantifizierbarer
Mac-Reserve ausdrücklich freigeben (`--accept-unquantified-host-reserve`), sofern ein sofortiger Abbruch bei
Druck oder spürbaren Auswirkungen auf andere Dienste ausreicht; oder nicht starten und **nicht nachgewiesen**
melden. Wenn eine harte Hostreserve Bedingung ist, braucht es zusätzlich einen belastbaren Nachweis physisch
verfügbarer Hostreserve und der maximalen zusätzlichen physischen Belegung der Test-VM unter der tatsächlichen
Nebenlast oder eine gesondert vereinbarte isolierte Testumgebung. Ohne Entscheidung startet kein Probecontainer.
Die Option überstimmt keine Telemetrie- oder Abbruchgrenze. Keine Dienste stoppen, keine Caches leeren.

**Reine Lesevorprüfungen** (in einem separaten, sauberen Checkout auf der unabhängig abgenommenen SHA; Variablen
`SHA` und `IMAGE` auf genau die bestätigten vollständigen IDs setzen):

```bash
SOCKET="$HOME/.colima/factory/docker.sock"
# SHA=40-stellige finale, unabhängig abgenommene PR-SHA
# IMAGE=sha256:… (vollständige ID des vorhandenen, für die Factory verwendeten Job-Images)
git rev-parse HEAD; git status --short
colima status --profile factory
colima ssh --profile factory -- cat /proc/meminfo /proc/pressure/memory /proc/sys/kernel/random/boot_id
/usr/sbin/sysctl hw.memsize hw.logicalcpu kern.memorystatus_vm_pressure_level
/usr/bin/vm_stat
docker --host "unix://$SOCKET" image inspect --format '{{.Id}} {{.Architecture}}' "$IMAGE"
docker --host "unix://$SOCKET" ps -a --filter status=running --filter status=paused --filter status=restarting \
  --format '{{.Names}} {{.State}} {{.Label "software-factory"}} {{.Label "sf.improve"}} {{.Label "sf.netcheck"}}'
```

Keine laufenden/pausierten/neustartenden Factory-, Improve- oder Netzcheck-Container; sonst **nicht starten**.
Die aktive Nebenlast nicht stoppen. Den ausdrücklich angegebenen Socket nicht durch einen Kontext oder Remote-Host
ersetzen. Wenn Profil/Socketeigentümer oder Image unklar sind, erst im Betreiberkanal bestätigen lassen.

**Exakter Aufruf** (der Ausgabeordner darf noch nicht existieren):

```bash
node --experimental-strip-types scripts/colima-load.ts \
  --socket "$SOCKET" --sha "$SHA" --image "$IMAGE" \
  --out "$HOME/factory-last-${SHA}-$(date +%Y%m%d-%H%M%S)" --isolated-window \
  --accept-unquantified-host-reserve
```

- Der Helfer überprüft Checkout, lokale Image-ID und Socket, beobachtet Docker-Start-/Restart-/Unpause-Ereignisse
  und fragt zusätzlich Containerzustände ab. Alle Docker-CLI-Aufrufe verwenden dieselbe private, temporäre
  Clientkonfiguration ohne Proxy-, Credential- oder Kontextvorgaben; sie wird nach dem Cleanup entfernt. Die
  persönliche Docker-Konfiguration wird nicht geändert. Ein kurzlebiger, netzloser Probecontainer bestätigt
  VM-Boot-ID und cgroup-v2-Messquellen (`memory.peak`,
  `pids.peak`, `cpu.stat` und Eventzähler) sowie lokale Werkzeuge. Er prüft per direktem Start einer temporären
  Skriptdatei auch, ob die Shell-Attrappen ausführbar sind (`context.probe.tmpExec`). Fehlende Kernelwerte sind keine Nullmessung;
  keine Änderung von VM oder Kernel für diesen Auftrag.
- **2, 4 und 8 getrennte Container, je zwei Wellen.** Mindestens 20 % gemessene CPU-Ausgangsreserve auf Mac und
  VM vor der Probe (fünf Messintervalle à mindestens zwei Sekunden) und vor jeder Welle. VM: `MemAvailable`
  muss vor dem Start mindestens 3 GiB + N × 2,5 GiB betragen (Probe: N=1, Stufe 8: 23 GiB), während des Laufs
  mindestens 3 GiB. macOS: Die Freiliste wird nur zur Diagnose protokolliert. Abbruch ab der Vorprüfung und
  wiederholt während Probe und Wellen bei macOS-Speicherdruck ungleich normal (`1`), VM Memory PSI `full avg10`
  > 1 %, verändertem VM-OOM-/Swapout- oder Mac-Swapout-Zähler, Verlust einer Messquelle oder Factory-Start.
  Stichproben ersetzen keinen atomaren Schutz und können kurze Druckspitzen übersehen; Swapout-/OOM-Zähler
  werden kumulativ verglichen. Bei Auswirkungen auf andere Dienste sofort manuell mit Strg+C abbrechen.
- Je Job: 2,5 GiB ohne Swap, 4096 Tasks, 240 s Laufzeit plus 5 s Killfrist, 768 MiB temporäres `/tmp`.
  Docker setzt für `--tmpfs` standardmäßig `noexec`; nur dieses private `/tmp` bekommt explizit `exec`, weil die
  Tests ihre `gh`-/Claude-Attrappen direkt starten und die archivierten Factory-Werkzeuge benutzen. `nosuid`,
  `nodev`, schreibgeschütztes Root, fehlende Capabilities und `no-new-privileges` bleiben unverändert.
  Nur interne tmpfs/Containerdateisysteme, keine Host-Mounts oder Secrets, keine Netzverbindung nach außen. Über
  stdin kommt ein Git-Archiv der festgelegten SHA; keine Daten aus dem laufenden Betrieb. Nach einer Startbarriere
  laufen lokale Repo-Tests (Runner, OpenAI-Worker, Phasen und Skripte) parallel zu einem Standard-Synthesejob mit
  drei Unterprozessen. Lokale Loopback-Testattrappen sind keine Modell-API-Aufrufe. Dieses Repo hat keinen App-Build;
  repräsentativ sind die echten Tests und synthetische Datei-/CPU-Arbeit, nicht Browser-, Fremdprojekt- oder
  Modelllast. Der separate Root-Test bleibt als UID 1001 übersprungen.
- Bei Abbruch räumt der Helfer nur Container mit seinem zufälligen Lauf-Label **und** seinem passenden Namen
  anhand der IDs auf; keine globale Bereinigung. Bei Docker-Ausfall begrenzt zusätzlich der Timeout im Testcontainer
  die Arbeit. Wenn Cleanup fehlschlägt, nur die im Bericht bezeichnete Laufmarke per `docker ps -a --filter
  label=sf.load-test=<token>` am selben Socket prüfen; vor manueller Entfernung Namen und IDs abgleichen.

**Ergebnis:** `report.json` enthält Kontext (SHA, Image, VM, Baseline/Nebenlast), die Container-IDs, Zeitreihen der
Gastreserve und Mac-Freiliste, Druck-, CPU- und Swap-/OOM-Zähler, je erfolgreich abgeschlossener Welle Durchsatz und Überlappung
sowie je Job Node-Testzahlen, CPU-Zeit, cgroup-RAM- und Task-Spitzen und Grenzereignisse. Ganzsystem-CPU enthält Nebenlast;
Spitzen pro Container sind nicht notwendig gleichzeitig. Bei Wellenabbruch enthält `waves[].jobs` (Schema 4)
auch die vor dem Cleanup belegten Einzelabschlüsse mit Testzahlen und Ressourcendaten. Bei Fehler oder Unterbrechung enthält `jobs[].diagnostics`
vor dem Cleanup beobachteten Docker-Zustand, Exitcode (nur bei beendetem Container), OOM-Flag und die belegte
Testsumme, soweit verfügbar. Der Node-Reporter schreibt fehlgeschlagene Testfälle sofort strukturiert ins Log:
maximal 20 je Job, mit relativem Testpfad, Zeile, Fehlertyp und freigegebenen Fehlercodes/Hinweisen (z. B. `EROFS`),
aber ohne rohe Ausgaben, Testnamen, Fehlermeldungen, Assertion-Werte, Zugangsdaten oder vollständige Stacks.
Falls verfügbar, nennt die Abschlusssumme ausgelassene Fehlerereignisse; eine fehlende Summe belegt keinen
Testabschluss. Logs und Zustand werden vor Cleanup parallel mit je 1,5 s Timeout abgefragt; bei unlesbaren
Quellen bleiben die Angaben unbekannt. Ein laufender Attach ohne beobachteten Abschluss gilt als **unterbrochen**, ein nicht begonnener Attach
oder nicht belegbarer Containerstatus als **nicht nachgewiesen**. Ein erfolgreicher Einzeljob macht die Welle
nicht erfolgreich; ein vollständiges `waves[].result` setzt die Nachweise für alle N Jobs und ihre Überlappung
voraus. Keine Aussage zur Latenz einzelner anderer Dienste aus den Summen ableiten. Nur bei zwei vollständigen Wellen pro Stufe, jeweils mindestens 1 s gemeinsamer Arbeitszeit aller N Jobs,
grünen Tests und ohne Grenzverletzung, Fehlschlag oder Cleanup-Fehler lautet das Gesamtergebnis **bestanden** (Exit 0).
Ein Abbruch oder Fehler während der Stufen ist **nicht bestanden**; eine fehlende/gescheiterte Vorprüfung ist
**nicht nachgewiesen**. Beides liefert Exit ≠ 0; nicht begonnene Folgestufen bleiben **nicht nachgewiesen**.

Im Factory-Worker werden Helfer und Negativfälle mit Attrappen und die lokalen Repo-Tests geprüft; die Mac-/Colima-
Ausführung bleibt bis zum Betreiberlauf offen. Erst der Betreiberbericht mit **bestandener Stufe 8** liefert den
hier geforderten Acht-Container-Nachweis. Betriebsfreigabe und Merge bleiben getrennte Entscheidungen.

### Erster realer Betreiberlauf (06.12.2026, 15:11 UTC)

`e3b15ad5821dd8c988d27111a37fd10db9f67b4a`, Image
`sha256:c71e486848094ae84a4c5584003d568bf3b757f757b4841e35bf9e2df6ae6052`: **nicht bestanden**.
Im ausdrücklich freigegebenen Fenster scheiterte Stufe 2/Welle 1: ein Job meldete 270 Tests (260 grün,
9 rot, 1 übersprungen, ca. 6,1 s); der andere wurde unterbrochen. Stufen 4 und 8 wurden nicht ausgeführt.
Laut Betreiber blieb der Hostdruck normal, VM-PSI full bei 0 und OOM-/Swapout-Zähler blieben unverändert.
Eigene Container wurden entfernt; die normale Startkapazität von zwei Plätzen ist wiederhergestellt.

Der alte Bericht verlor die neun Testfälle durch die gekürzte TAP-Rohausgabe. Die vollständige archivierte
Suite und Standard-Synthese parallel als UID 1001 mit bereinigter Umgebung reproduzierten die neun roten
Tests im Linux-Worker nicht. Identisches Betreiberimage, getrennte Container mit schreibgeschütztem Root,
768 MiB tmpfs, `--network=none`, 2,5 GiB ohne Swap und 4096 Tasks sind dort nicht vollständig nachstellbar.

### Zweiter Betreiberlauf und Ursachenprobe (06.12.2026)

Auch `68bf6ef0591f874f0bc1cbc183705c7ed7b295f6` bestand mit demselben Image Stufe 2/Welle 1 nicht:
beide Container Exit 1 ohne OOM, je 271 Tests (261 grün, 9 rot, 1 Root-Skip). Die Normalkapazität ist wieder zwei.
Im Worker reproduzierte das vollständige Git-Archiv als UID 1001 mit bereinigter Umgebung auf einem echten
`noexec`-tmpfs (`/dev/shm`, auch als `TMPDIR`) dieselben neun Test-/Assertion-Orte und dieselbe Testsumme.
Der Kernel verweigert dort den Direktstart der temporären `gh`-Attrappe: der E2E-Test bekommt kein JSON;
bei PATH-Aufrufen überspringt die Shell die nicht ausführbare Attrappe, und die Folgeartefakte bleiben aus.
Im [Docker-Daemon](https://github.com/moby/moby/blob/v28.5.2/daemon/oci_linux.go#L519-L533) ist `noexec`
der Default für diesen tmpfs-Aufruf. Der Helfer setzt deshalb ausschließlich für das eigene `/tmp` explizit `exec`
und prüft die tatsächliche Ausführung vor der ersten Welle. Keine Tests entfernt oder Prüfgrenzen geändert.

Nach unabhängiger Prüfung der Korrektur den oben dokumentierten Lauf im Betreiberkanal auf der finalen SHA
mit derselben bestätigten Image-ID und erneuter Vorprüfung ausführen. Bei Rot `report.json` auswerten;
keine Wiederholung auf `e3b15ad` oder `68bf6ef` und keine Freigabe ohne vollständigen grünen 2/4/8-Nachweis.
