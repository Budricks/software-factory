# Belastungsbericht: 2, 4 oder 8 Agent-Plätze

Stand: 2026-12-06 · Ticket #18 (Spec #4) · Rohdaten: [`belastungsbericht-messung.json`](belastungsbericht-messung.json)

> **Wichtigste Einschränkung vorweg.** Gemessen wurde im Factory-Baucontainer, **nicht auf dem Produktionshost**
> (Hostinger KVM 2, 2 vCPU / 8 GB RAM) und **nicht mit echten Docker-Containern je Job**. Die Jobs sind synthetisch
> (keine Modellaufrufe, kein echter `next build`). Dieser Bericht ist deshalb **kein Betriebsnachweis** für eine
> Erhöhung von `maxParallel`. Er liefert Größenordnungen, prüft den Planer unter Last und enthält unten einen
> ausführbaren Testplan, mit dem der Betreiber die Messung auf dem echten Host nachholt.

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
  OOM aus cgroup `memory.events` (`oom_kill`), Prozessgrenze aus cgroup `pids.max`.

## 2. Messumgebung

| Größe | Wert |
|---|---|
| CPU | 8 Kerne (`nproc` = 8), cgroup `cpu.max` = unbegrenzt |
| RAM (Kernel `MemTotal`) | 27,3 GiB |
| cgroup `memory.max` | 20 GiB, `memory.swap.max` = 0 (kein Swap) |
| cgroup `pids.max` | 4 096; `ulimit -u` unbegrenzt |
| Node / Kernel | v26.13.1 / 6.8.0-117-generic |
| Isolation | **ein** Container (Factory-Baucontainer), alle Jobs als Prozesse darin, kein Docker je Job |
| Nebenlast | Host wird geteilt (Load vor dem Lauf 3,4–7,6 aus früheren Läufen/anderen Diensten), nicht kontrollierbar |

Zwei Wiederholungen direkt hintereinander lagen bei allen Werten innerhalb von ±1 %.

## 3. Ergebnisse je Stufe

| Stufe (Plätze) | 2 | 4 | 8 |
|---|---|---|---|
| Jobs (gesamt / fertig / Fehler) | 4 / 4 / 0 | 8 / 8 / 0 | 16 / 16 / 0 |
| OOM-Kills (cgroup) | 0 | 0 | 0 |
| Gesamtlaufzeit | 20,4 s | 32,2 s | 53,7 s |
| Durchsatz | 11,8 Jobs/min | 14,9 Jobs/min | 17,9 Jobs/min |
| Laufzeit je Job (Median) | 10,2 s | 16,0 s | 26,8 s |
| CPU-Zeit der Jobs gesamt | 104 CPU-s | 213 CPU-s | 426 CPU-s |
| genutzte Kerne (Ø) | 5,1 von 8 | 6,6 von 8 | 7,9 von 8 |
| Host-CPU belegt (Ø) | 64 % | 84 % | **99,5 %** |
| RAM Prozessbaum Ø | 1,78 GiB | 4,00 GiB | 8,70 GiB |
| RAM Prozessbaum Spitze | 2,57 GiB | 5,19 GiB | **10,29 GiB** |
| cgroup `memory.current` Spitze | 2,72 GiB | 5,22 GiB | 9,81 GiB |
| größter Einzelprozess (maxRSS) | 0,47 GiB | 0,49 GiB | 0,47 GiB |
| Prozesse Spitze / Grenze | 8 / 4 096 | 16 / 4 096 | 32 / 4 096 |
| Planer: höchstens gleichzeitig (gesamt / je Repo) | 2 / 1 | 4 / 2 | 8 / 2 |

Beobachtungen:

- **RAM wächst linear**: ≈ 1,3 GiB Spitze je synthetischem Job, unabhängig von der Stufe. Es gibt keinen
  Mengenrabatt – acht Jobs brauchen achtmal so viel.
- **CPU ist der Engpass, sobald die Kerne voll sind.** Ab Stufe 4 steigt der Durchsatz kaum noch (14,9 → 17,9 Jobs/min),
  die Laufzeit je Job aber stark (10 s → 27 s). Mehr Plätze machen hier nicht schneller, nur jeden Job langsamer.
- **Prozessgrenzen** sind weit entfernt: 4 Prozesse je Job gegen 4 096 je Container (`--pids-limit 4096`).
- **Planer unter Last:** Globales Limit und Projektlimit wurden in jeder Stufe exakt eingehalten, alle Repos wurden
  reihum bedient (Startreihenfolge in den Rohdaten, `scheduler.startOrder`).

## 4. Übertragung auf den Produktionshost (Schätzung)

Hostinger KVM 2: **2 vCPU, 8 GB RAM**, laut Einrichtung ohne Swap-Vorgabe. Grobe Abschätzung des festen Bedarfs:

| Posten | Schätzung |
|---|---|
| Ubuntu, systemd, dockerd/containerd, journald | 0,7–1,0 GB |
| Runner (`bun run runner/main.ts`) | 0,1–0,2 GB |
| Caddy (`sf-caddy`) | ≈ 0,05 GB |
| Vorschau-Container (`preview.max` = 1, Limit `preview.memory` = 1 500 MiB) | bis 1,5 GB |
| Reserve für Seitencache/Docker-Builds der Job-Images | ≈ 0,5–1,0 GB |
| **Summe fest** | **≈ 2,9–3,8 GB** |

Für Agent-Container bleiben damit **≈ 4–5 GB**. Je Agent-Container gilt `containerMemory` = 3 GB als **Obergrenze,
nicht als Reservierung**; Docker-Limits sind überbuchbar. 8 × 3 GB = 24 GB stehen auf diesem Host **nicht** zur
Verfügung, auch 4 × 3 GB nicht. Ob es trotzdem reicht, hängt von der tatsächlichen Spitze echter Läufe ab
(Claude Code + Unteragenten + `next build`/Tests). Die synthetischen 1,3 GiB je Job sind dafür nur eine Untergrenze.

- **RAM:** Mit 1,3 GiB je Job passen rechnerisch 3 Jobs; mit realistischen Build-Spitzen von 2–3 GB nur 1–2
  gleichzeitig in der Spitze. Läuft der Host-RAM voll, greift der **globale OOM-Killer**, der auch Runner, Caddy oder
  die Vorschau treffen kann – das Containerlimit schützt davor nicht.
- **CPU:** Ein synthetischer Job braucht ≈ 26 CPU-Sekunden. Auf 2 vCPU liegt der Höchstdurchsatz damit bei
  ≈ 4–5 solcher Jobs pro Minute, egal wie viele Plätze. Echte Läufe warten den Großteil der Zeit auf das Modell
  (wenig CPU), Builds und Tests kommen aber stoßweise und gleichzeitig – dann teilen sich alle Läufe 2 Kerne.
- **Prozesse:** unkritisch (Limit je Container 4 096, Vorschau 2 048).

## 5. Empfehlung (mit Vorbehalten)

1. **KVM 2 (2 vCPU / 8 GB): bei `maxParallel` = 2 bleiben.** Die Messung gibt keinen Hinweis, dass 4 oder 8 auf
   diesem Host sicher sind; die RAM-Rechnung spricht dagegen.
2. **4 Plätze** nur nach dem Testplan unten auf dem echten Host und nur, wenn alle Abbruchkriterien eingehalten sind –
   eher nach Ausbau auf ≥ 4 vCPU / 16 GB.
3. **8 Plätze** erst auf einem deutlich größeren Host (Richtwert ≥ 8 vCPU / 32 GB) **und** nach erneutem Testplan
   mit Stufe 8. Ggf. `containerMemory` und `maxParallelPerRepo` = 2 beibehalten.
4. Erhöhung nur schrittweise (2 → 3 → 4 …), jeweils einige Tage `factory-stats` und `free -m`/`dmesg` beobachten.
   Rückweg: `maxParallel` in `/etc/software-factory/config.json` wieder auf 2 setzen; laufende Jobs laufen weiter,
   es starten nur keine neuen über dem Limit.

Vorbehalte: synthetische Last statt echter Agent-Läufe; ein Container statt Docker je Job; 8 statt 2 Kerne; geteilter
Host mit nicht kontrollierbarer Nebenlast; keine Vorschau, kein Caddy, kein Runner gleichzeitig gemessen.

## 6. Testplan für den Betreiber auf dem echten Host

Läuft **als Betreiber direkt auf dem Host** (SSH, root), nicht aus der Factory heraus. Kein Docker-Socket wird in einen
Container gereicht. Die Test-Container haben **kein Netz** (`--network none`) und dieselben Limits wie Agent-Container
(`runner/main.ts`, `agentLimits`). Zeitbedarf ≈ 15 Minuten. Am besten in einem ruhigen Zeitfenster ohne laufende
Agent-Jobs; der Runner muss dafür nicht gestoppt werden, laufende Jobs zählen dann aber mit.

### 6.1 Vorbereitung und Ausgangslage

```sh
cd /opt/software-factory && git fetch && git checkout <SHA-mit-diesem-Bericht>   # nur Lesen, kein Neustart
nproc; free -m; swapon --show
cat /proc/pressure/memory /proc/pressure/cpu
docker ps --format '{{.Names}}\t{{.Status}}' ; docker stats --no-stream
docker run --rm --entrypoint node software-factory-job:latest --version
```

Erwartet: `nproc` = 2, `free -m` zeigt `available` ≥ 5 000 MB ohne laufende Agent-Jobs, Node-Version ≥ v22.6.
**Nicht starten**, wenn `available` < 4 000 MB oder bereits Agent-Container (`sf-…`) laufen, die nicht unterbrochen
werden dürfen.

### 6.2 Messung je Stufe (N = 2, danach 4, nur bei Erfolg 8)

```sh
N=2   # danach 4, danach 8
OUT=/tmp/sf-load-$N; rm -rf "$OUT"; mkdir -p "$OUT"; chmod 777 "$OUT"
( while true; do date +%T; free -m | sed -n 2p; cat /proc/pressure/memory | head -1;
  docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}} {{.PIDs}}' --filter label=sf-load=1; sleep 2; done ) > "$OUT/monitor.log" 2>&1 &
MON=$!
for i in $(seq 1 $N); do
  docker run -d --name sf-load-$i --label sf-load=1 --network none \
    --memory 3g --memory-swap 3g --pids-limit 4096 --shm-size 1g \
    -v /opt/software-factory:/src:ro -v "$OUT":/out --entrypoint node software-factory-job:latest \
    --experimental-strip-types /src/scripts/load-test.ts --levels 1 --jobs-per-slot 2 --out /out/job-$i.json
done
docker wait $(docker ps -aq --filter label=sf-load=1)
kill $MON
for i in $(seq 1 $N); do docker inspect -f '{{.Name}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' sf-load-$i; done
for f in "$OUT"/job-*.json; do node -e 'const l=require(process.argv[1]).levels[0];console.log(l.jobs.completed,l.jobs.failed,l.runtime.wallSeconds,(l.memory.peakTreeRssBytes/2**30).toFixed(2)+"GiB",l.processes.peak)' "$f"; done
dmesg -T | grep -iE 'out of memory|oom-kill' | tail
docker rm $(docker ps -aq --filter label=sf-load=1)
```

Erwartet je Container: `exit=0 oom=false`, Ausgabe `2 0 <Sekunden> ~1.3GiB 4` (2 Jobs fertig, 0 Fehler).
In `monitor.log`: `available` bleibt ≥ 1 500 MB, `some avg10` von `/proc/pressure/memory` bleibt unter 10.
Kein neuer `dmesg`-Eintrag zu OOM. Laufzeit je Stufe notieren: Steigt sie von N = 2 auf N = 4 um mehr als das Doppelte,
ist die CPU der Engpass.

### 6.3 Abbruchkriterien (sofort aufräumen)

Abbrechen mit `docker rm -f $(docker ps -aq --filter label=sf-load=1); kill $MON`, sobald eines eintritt:

- `free -m`: `available` < 1 000 MB oder Swap-Nutzung steigt laufend,
- `/proc/pressure/memory`: `full avg10` > 5,
- ein Container mit `oom=true`, `exit` ≠ 0 oder ein OOM-Eintrag in `dmesg`,
- Runner oder Caddy reagieren nicht mehr (`systemctl is-active software-factory`, Vorschau-URL lädt nicht),
- ein echter Agent-Job läuft deutlich langsamer oder bricht ab.

### 6.4 Auswertung

Die Stufe N gilt als **tragfähig**, wenn alle Container `exit=0 oom=false` melden, kein Abbruchkriterium greift
und `available` mit Reserve für Vorschau (1,5 GB) und einen echten Build über 1 GB bleibt. Weil die synthetische Last
leichter ist als ein echter Lauf mit `next build`, gilt: **Tragfähig im Testplan ist notwendig, aber nicht hinreichend.**
Danach `maxParallel` höchstens auf diese Stufe setzen, mit echten Läufen beobachten, Rückweg siehe Abschnitt 5.
