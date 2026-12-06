# Belastungsbericht: 2, 4 oder 8 Agent-Plätze

Stand: 2026-12-06 · Messung in #25 für Ticket #18 (Spec #4) · Rohdaten: [`belastungsbericht-messung.json`](belastungsbericht-messung.json)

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

## 6. Testplan für den Betreiber

**Nur auf einem isolierten Testhost** mit vergleichbarer Hardware, Docker, cgroup v2 und repräsentativer
Nebenlast (z. B. Vorschau und Reverse Proxy ohne Produktionszugänge). Nicht auf dem produktiven Checkout oder
mit parallelen produktiven Factory-Jobs testen. Keine Host-Mounts, kein Docker-Socket im Testcontainer, kein Netz.
Verwende einen separaten Checkout des zu prüfenden Commit und eine lokal vorhandene, geprüfte Job-Image-ID.

Vor jeder Stufe Basiswerte sichern: `nproc; free -m; swapon --show; cat /proc/pressure/{memory,cpu}; docker stats --no-stream`.
Nur mit ausreichend Reserve für die erwartete Last beginnen (Richtwert **1,3 GiB × N zusätzlich** plus mindestens
1,5 GiB freie Reserve). Bei geringerem Spielraum gilt die Stufe als nicht nachgewiesen, nicht als bestanden.
Zuerst `N=2`; nur nach erfolgreicher Auswertung mit `N=4`, dann `N=8` wiederholen.

```bash
set -euo pipefail
N=2
SHA=$(git rev-parse HEAD)  # im separaten Testcheckout
IMAGE=$(docker image inspect --format '{{.Id}}' software-factory-job:latest)
OUT=$(mktemp -d)
printf 'SHA=%s\nIMAGE=%s\nN=%s\n' "$SHA" "$IMAGE" "$N" > "$OUT/context.txt"
printf 'Ergebnisse: %s\n' "$OUT"
names=()
cleanup() { if ((${#names[@]})); then docker rm -f "${names[@]}" >/dev/null || true; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for ((i=1; i<=N; i++)); do
  name=$(docker create --network none --memory 3g --memory-swap 3g --pids-limit 4096 --shm-size 1g \
    --entrypoint bash "$IMAGE" -c 'cd /tmp/sf-load-src && exec timeout 600 node --experimental-strip-types scripts/load-test.ts --levels 1')
  names+=("$name")
  git archive --prefix=sf-load-src/ "$SHA" scripts/load-test.ts runner/scheduler.ts | docker cp - "$name":/tmp
done
printf '%s\n' "${names[@]}" > "$OUT/containers.txt"
start=$SECONDS
for name in "${names[@]}"; do docker start "$name" >/dev/null; done
while :; do
  {
    date -Is; free -m; cat /proc/pressure/{memory,cpu}
    docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}} {{.PIDs}}'
  } >> "$OUT/monitor.log" 2>&1
  awk '/MemAvailable:/ { exit !($2 >= 1536000) }' /proc/meminfo || { echo 'Zu wenig Hostreserve'; exit 1; }
  awk '/^full / { split($2,a,"="); exit !(a[2] <= 5) }' /proc/pressure/memory || { echo 'Speicherdruck'; exit 1; }
  active=0
  for name in "${names[@]}"; do
    state=$(docker inspect -f '{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$name")
    case "$state" in
      'true 0 false') active=1 ;;
      'false 0 false') docker logs "$name" > "$OUT/$name.json" 2> "$OUT/$name.log" ;;
      *) docker logs "$name" > "$OUT/$name.json" 2> "$OUT/$name.log"; echo "$name: $state"; exit 1 ;;
    esac
    printf '%s %s\n' "$name" "$state" >> "$OUT/states.log"
  done
  ((active)) || break
  ((SECONDS - start < 620)) || exit 1
  sleep 1
done
printf 'wallSeconds=%s\n' "$((SECONDS - start))" >> "$OUT/context.txt"
for f in "$OUT"/*.json; do
  jq -e '.levels[0] | .jobs.completed == 2 and .jobs.failed == 0 and .jobs.oomKills == 0' "$f" >/dev/null
done
```

Erwartet: N JSON-Dateien mit je zwei fertigen Jobs; `monitor.log`, `states.log` und `context.txt` dokumentieren den
Versuch. Die Stufe misst Containerressourcen einzeln; der integrierte Planer wird im Mehrprozesslauf aus Abschnitt 1
geprüft. Prozessbaum-RSS summiert ggf. gemeinsam genutzte Seiten. Für den Vergleich mit `pids.max` zählt
`processes.cgroupPeakTasks` (inkl. Threads), nicht die Anzahl der Jobprozesse. Fehlende cgroup-Werte sind unbekannt,
kein Nullbefund. Der Stufendurchsatz ergibt sich aus `2 × N / wallSeconds × 60` (Jobs/min, inklusive Monitoring).

Zusätzlich während des Laufs Nebenlast, Vorschau und Host beobachten. **Mit Strg+C abbrechen**, falls Swap laufend
wächst, ein Host-OOM neu im Kerneljournal auftaucht, die Vorschau ausfällt oder andere Dienste deutlich langsamer
werden. Der Trap räumt ausschließlich die eigenen Testcontainer auf. Keine nächsthöhere Stufe bei Abbruch, Fehler,
OOM, nicht ausreichender RAM-Reserve oder unvertretbarer Laufzeit. Eine bestandene synthetische Stufe ist ein
Messwert, **keine** automatische Betriebsfreigabe.

Prüfgrenze in #25: Der Einzellauf aus einem entpackten Git-Archiv wurde lokal mit `--levels 1 --workload tiny`
geprüft (zwei Jobs, kein Fehler). Docker-CLI und Docker-Socket fehlen im Baucontainer; der Docker- und
Nebenlastteil des Betreiberplans bleibt dort ungetestet.
