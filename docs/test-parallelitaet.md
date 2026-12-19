# Test-Parallelität im Job-Container: Messbericht „vorher“ und „nachher“

Stand: 2026-12-19 · Tickets #133 (vorher) und #136 (nachher), Spec #130 · Zielrepo `Budricks/entscheidungs-eingang` auf `a50c294`
(Klon unter `/tmp`, nicht verändert) · Rohdaten: [`test-parallelitaet-messung.json`](test-parallelitaet-messung.json)

> **Messgrenze.** Gemessen wurde in **einem** Factory-Baucontainer, ohne Docker. Eine `--cpus`-Grenze ließ sich
> hier weder setzen noch messen. Was `os.availableParallelism()` unter `--cpus` liefert, ist aus der libuv-Quelle
> belegt. Die Betreiber-Messung dazu steht in Abschnitt 3. Nebenlast auf dem Host (Load 3,5–5,2) war nicht kontrollierbar.

> **Nachher (#136):** Tabelle vorher/nachher in [Abschnitt 8](#8-nachher-factory-verify-mit-worker-grenze-136),
> Nachweislauf bei mindestens 6 belegten Plätzen und Betreiber-Anleitung in
> [Abschnitt 9](#9-nachweislauf-bei-mindestens-6-belegten-plätzen-betreiber-anleitung).

## Ergebnis auf einen Blick (vorher)

| | Wert im Baucontainer | Kommando |
|---|---|---|
| **gesehen**: `nproc` | 8 | `nproc` |
| **gesehen**: `os.availableParallelism()` | 8 | `node -p 'os.availableParallelism()'` |
| **gesehen**: `os.cpus().length` | 8 | `node -p 'os.cpus().length'` |
| **gesehen**: cgroup `cpu.max` | `max 100000` (keine Quote) | `cat /sys/fs/cgroup/cpu.max` |
| **gesehen**: cgroup `cpuset.cpus.effective` | `0-7` | `cat /sys/fs/cgroup/cpuset.cpus.effective` |
| Node / libuv | v26.13.1 / 1.52.1 | `node -p 'process.versions.node + " " + process.versions.uv'` |
| **zugeteilt**: `docker run` des Läufers | **keine CPU-Grenze**: kein `--cpus`, kein `--cpuset-cpus`, keine `--cpu-shares` | `runner/main.ts`, `agentLimits` |
| **Worker vorher**: Vitest (`npm test`) | **1** Fork-Prozess gleichzeitig, **188** nacheinander (einer je Testdatei) | Abschnitt 4 |
| **Worker vorher**: Playwright (`npm run test:e2e`) | **1** Worker-Prozess, dazu bis zu 7 Chromium-Prozesse und der Next-Server | Abschnitt 4 |

Kernaussagen:

1. Die gemeldeten **„181 Vitest-Worker“ waren nicht gleichzeitig.** Vitest startet in entscheidungs-eingang für
   jede Testdatei einen neuen Fork-Prozess, nacheinander. Am 16.12.2026 hatte das Repo genau **181** Testdateien.
   Heute sind es 188, und gemessen wurden 188 verschiedene Worker-PIDs bei höchstens einem aktiven.
2. **Die Worker-Zahl ist in diesem Zielrepo schon minimal.** `vitest.config.ts` setzt `fileParallelism: false`
   (→ 1 Worker), `playwright.config.ts` setzt `workers: 1`. Eine Worker-Variable kann dort nichts mehr senken.
   Die CPU-Last eines Containers kommt aus dem ganzen Prozessbaum: Vitest-Hauptprozess mit ~34 Threads,
   Chromium, Next-Server, `next build`, `tsc`, ESLint und dem Agenten selbst.
3. **`VITEST_MAX_WORKERS` wird gelesen und über `npm test` weitergereicht. Es ist aber eine Überschreibung,
   keine Obergrenze.** Es schlägt sogar `fileParallelism: false`: Mit `VITEST_MAX_WORKERS=4` liefen 4 Forks gleichzeitig.
4. **Playwright liest keine Umgebungsvariable für Worker.** Ohne Config-Änderung geht nur `--workers` auf der
   Kommandozeile. Die Vorgabe `50%` rechnet mit `os.cpus().length` und beachtet damit **keine** `--cpus`-Quote.

## 1. CPUs gesehen

Alle Werte der Tabelle oben liest das Messskript selbst mit und legt sie unter `umgebung` ab (Abschnitt 5).

- `nproc` (GNU coreutils 9.4, Ubuntu 24.04) zählt die CPU-Affinität (`sched_getaffinity`). Eine cgroup-Quote
  berücksichtigt diese Fassung nicht.
- `os.cpus().length` zählt die online gemeldeten CPUs des Hosts. Affinität und Quote bleiben dabei unberücksichtigt.
- `os.availableParallelism()` ruft `uv_available_parallelism()` auf. Siehe Abschnitt 3.

## 2. CPUs zugeteilt

`agentLimits` in `runner/main.ts` setzt für jeden Job-Container nur
`--memory <containerMemory> --memory-swap <containerMemory> --pids-limit 4096 --shm-size 1g`.
Es gibt **keine CPU-Grenze**. Jeder Container darf alle Kerne des Docker-Hosts nutzen, also der Colima-VM `factory`
mit 8 vCPU (siehe [Belastungsbericht](belastungsbericht.md), Abschnitt 4). Im Container steht darum
`cpu.max = max` und `cpuset = 0-7`. Alle Werkzeuge sehen 8 CPUs, egal wie viele Plätze belegt sind.
Bei 8 belegten Plätzen teilen sich bis zu 8 Container 8 vCPU, und jeder plant seine Parallelität für 8.

## 3. Beachtet `os.availableParallelism()` eine `--cpus`-Quote?

**Laut Quelle ja, ab libuv 1.49.0. Messung im Container steht aus (Messgrenze: kein Docker im Baucontainer).**

- libuv v1.52.1, `src/unix/core.c`, `uv_available_parallelism()`: zählt zuerst die Affinität und nimmt dann
  `uv__get_constrained_cpu()`. Ist die Quote kleiner, gilt die Quote.
- libuv v1.52.1, `src/unix/linux.c`, `uv__get_cgroupv2_constrained_cpu()`: liest `cpu.max` auf jeder Ebene
  der cgroup-Hierarchie, rechnet `limit / period` **ganzzahlig abgerundet**, mindestens 1, und nimmt das Minimum.
  `--cpus 2.5` ergibt also 2, `--cpus 0.5` ergibt 1.
- libuv-ChangeLog: 1.49.0 (2024-09-25) „linux: fix uv_available_parallelism using cgroup“, 1.51.0
  „linux: align CPU quota calculation with Rust“, 1.52.0 „linux: handle cgroups cpu.max with limit < period“.
  Das Job-Image hat Node v26.13.1 mit libuv 1.52.1, alle drei Änderungen sind enthalten.
- `os.cpus().length` und damit Playwrights `50%`-Vorgabe beachten die Quote **nicht**. `nproc` 9.4 auch nicht.

Docker setzt `--cpus N` als cgroup-v2-`cpu.max` „N×100000 100000“ und `--cpuset-cpus` als Affinität.
**Betreiber-Messung** am Docker-Host (Image wie im Betrieb):

```bash
for opt in "" "--cpus 2" "--cpus 2.5" "--cpus 0.5" "--cpuset-cpus 0-1"; do
  echo "== ${opt:-ohne Grenze}"
  docker run --rm $opt --network none --entrypoint bash software-factory-job:latest -c \
    'nproc; cat /sys/fs/cgroup/cpu.max; node -p "[os.availableParallelism(), os.cpus().length, process.versions.uv].join(\" \")"'
done
```

Erwartet laut Quelle: `--cpus 2` → `nproc` 8, `cpu.max` `200000 100000`, `availableParallelism` 2, `cpus` 8.
`--cpus 2.5` → 2, `--cpus 0.5` → 1, `--cpuset-cpus 0-1` → `nproc` 2, `availableParallelism` 2, `cpus` 8.

## 4. Worker zählen

### Zählweise

Gezählt wird **je Container** und **getrennt nach Rolle**. Grundlage ist der Prozessbaum des Testbefehls aus `/proc`:

| Rolle | Erkennung (Kommandozeile) | Art |
|---|---|---|
| `vitest-worker` | `vitest/dist/workers/forks.js` bzw. `vmForks.js` | **Prozess** (Pool `forks`, Vorgabe in Vitest 5.1.2) |
| `vitest-haupt`, `vitest-watchdog` | `…/vitest run`, Prozesstitel `vitest-watchdog` | Steuerprozesse, keine Worker |
| `playwright-worker` | `playwright/lib/worker/workerProcessEntry.js` | **Prozess** |
| `playwright-haupt`, `browser`, `webserver` | `playwright test`, `/ms-playwright/…`, `next-server` | kein Worker; Last je Worker |

- **Worker = Prozess der Rolle `*-worker`**, nicht Thread. Threads zählt das Skript getrennt, als Summe der
  Threads der Rolle (`threadsMax`) und als Node-`worker_threads` (Thread-Name `WorkerThread`, `workerThreadsMax`).
  Letzteres wäre der Worker bei Vitest-Pool `threads`.
- `gleichzeitigMax` = höchste Zahl gleichzeitig laufender Worker in einer Stichprobe. **Das ist die Worker-Zahl.**
- `verschiedenGesamt` = verschiedene PIDs über den ganzen Lauf. Das ist nur eine Untergrenze, weil kurze
  Prozesse zwischen zwei Stichproben fehlen können. Bei 25 ms Takt wurden alle 188 Forks erfasst, bei 200 ms nur 146.
- Messartefakt: Beim Wechsel zwischen zwei Testdateien kann eine Stichprobe den endenden und den neuen Fork
  zugleich sehen. Ein frisch geforkter Prozess trägt vor seinem `exec` auch noch die Kommandozeile des Elternprozesses.
  Darum steht `gleichzeitigMax` bei Vitest auf 2, obwohl laut Quelle nur einer arbeitet.

### Ergebnis vorher (entscheidungs-eingang `a50c294`, Vitest 5.1.2, Playwright 1.65.0)

| Lauf | Worker gleichzeitig | Worker verschieden | Bemerkung |
|---|---|---|---|
| `npm test` (25 ms Takt, ganzer Lauf, 223 s) | 1 (Messung 2, siehe oben) | **188** = Zahl der Testdateien | Vitest-Hauptprozess bis 34 Threads, Fork bis 11 Threads |
| `npm run test:e2e` (300 s Stichprobe, 261 Tests grün) | **1** | 1 | bis 7 Chromium-Prozesse (96 Threads), Next-Server 38 Threads |

In allen Vitest-Läufen schlugen 8 Testdateien zu `scripts/betrieb/ausrollen.zsh` fehl: In diesem Container fehlt
`zsh`, das `.factory/Dockerfile` des Zielrepos bringt es mit. In zwei von drei vollen Läufen (330 s bzw. 386 s)
liefen außerdem 5 bzw. 8 Tests in die 5-s-Zeitgrenze, obwohl nur ein Fork arbeitete. Der dritte Lauf (223 s)
blieb ohne Zeitüberschreitung. Die Zeitgrenzen reißen also schon durch Nebenlast auf dem Host, nicht erst durch
viele Worker.

### Woher die „181 Vitest-Worker“ kommen können

- **Summe über den Lauf statt gleichzeitig (passt genau).** `fileParallelism: false` → `maxWorkers = 1`. Mit
  `isolate: true` (Vorgabe) legt Vitest jede Testdatei in eine eigene sequenzielle Gruppe und startet für jede
  einen neuen Fork. Belege stehen in den Abschnitten 6 und 7. Am 16.12.2026 (z. B. `fe2868c`, `9c3f9a0`)
  hatte `src/` genau 181 `*.test.ts`, mit derselben `vitest.config.ts` und Vitest 5.1.2.
- Threads statt Prozesse: Ein `ps -eLf` zählt im Vitest-Baum eines Containers etwa 50 Threads (Haupt 34, Fork 11,
  Watchdog 7). 181 ergibt sich daraus nur zufällig über mehrere Container.
- Summe gleichzeitiger Prozesse über 8 Container: höchstens 8 Forks plus 8 Watchdogs. Das passt nicht.
- Mehrere Projekte oder Pools: Die Config hat weder `projects` noch einen eigenen `pool`. Das passt nicht.

## 5. Messung wiederholen

Das Skript [`scripts/worker-zaehlung.ts`](../scripts/worker-zaehlung.ts) startet den Befehl, liest alle
`--intervall` ms den Prozessbaum aus `/proc` und schreibt am Ende JSON mit `umgebung` (gesehene CPUs, Node/libuv)
und `zaehlung` (je Rolle) auf stdout. Die Testausgabe geht nach stderr. `--max-sekunden` bricht nach der Zeit ab
und beendet auch abgesetzte Nachfahren wie den Playwright-Webserver. Das Ergebnis heißt dann Stichprobe
(`"abgebrochen": true`). Das Zielrepo wird nicht verändert, nur `npm ci` und `npm run build` laufen im Klon.

```bash
gh repo clone Budricks/entscheidungs-eingang /tmp/ee && cd /tmp/ee && git checkout a50c294
npm ci
Z=/pfad/zu/software-factory/scripts/worker-zaehlung.ts
node --experimental-strip-types $Z --intervall 25 --max-sekunden 540 -- npm test > vitest.json
npm run build
node --experimental-strip-types $Z --intervall 200 --max-sekunden 300 -- npm run test:e2e > playwright.json
jq '{umgebung, w: .zaehlung.rollen}' vitest.json playwright.json
```

Für die Nachher-Messung dieselben Aufrufe mit den Variablen bzw. im begrenzten Container wiederholen.

## 6. Weiterleitung durch `npm test` und was Vitest/Playwright lesen

`.factory/setup.json` des Zielrepos: `"test": "npm test"` → `vitest run`, `"e2e": "npm run test:e2e"` →
`playwright test`. `factory-verify` startet jeden Check als `bash -lc "$CMD"` und vererbt seine Umgebung.

| Weg | Vitest 5.1.2 | Playwright 1.65.0 |
|---|---|---|
| **Umgebung** über `npm test` / `npm run test:e2e` | **wird weitergereicht und gelesen**: `VITEST_MAX_WORKERS=4 npm test` → 4 Forks gleichzeitig | wird weitergereicht, aber **keine Worker-Variable**: `PLAYWRIGHT_WORKERS=2 PW_WORKERS=2` → 1 Worker („using 1 worker“) |
| **Argumente** (`npm test -- …`) | weitergereicht (`vitest run --maxWorkers=4`), aber `fileParallelism: false` gewinnt → 1 Fork | weitergereicht und wirksam: `npm run test:e2e -- --workers=2` → 2 Worker („using 2 workers“) |
| Vorgabe ohne Angabe | `availableParallelism() − 1` (beachtet `cpu.max`) | `50%` von `os.cpus().length` (beachtet `cpu.max` **nicht**) |

Belege im installierten `node_modules` (Zeilen in dieser Fassung):

- Vitest `dist/chunks/index.6pLw0FLK.js`:
  - Z. 1646–1649 `getDefaultMaxWorkers`: `availableParallelism()`, ohne Watch `count − 1`.
  - Z. 8943 `resolved.pool ??= "forks"`.
  - Z. 8991 `maxWorkers` aus Config/CLI, sonst Vorgabe.
  - Z. 8998–9000: `fileParallelism === false` → `maxWorkers = 1`.
  - **Z. 9163–9166**: `if (process.env.VITEST_MAX_WORKERS) { resolved.maxWorkers = Number.parseInt(…) }`. Das steht
    **nach** der `fileParallelism`-Regel und überschreibt sie.
  - Z. 6390: Bei `isolate` und `maxWorkers === 1` bekommt jede Datei ihre eigene sequenzielle Gruppe.
  - Z. 6093–6094 `getPoolRunner`: nur bei `isolate === false` wird ein Runner wiederverwendet.
  - `VITEST_MIN_WORKERS` oder eine andere Worker-Variable kommt in `dist/` nicht vor.
- Playwright `lib/common/index.js`:
  - Z. 555 `workers: resolveWorkers(takeFirst(debug ? 1, CLI --workers, config.workers, "50%"))`.
  - Z. 652–672 `resolveWorkers`, Prozentwerte über `os.cpus().length` (Z. 660).
  - `lib/program.js` Z. 228 `-j, --workers`.
  - In `playwright`, `playwright-core` und `@playwright/test` liest kein `process.env.*` die Worker-Zahl.
    Die Suche nach `process.env.*WORK*` findet nur `TEST_WORKER_INDEX`, `JEST_WORKER_ID` und Service-Worker-Schalter.

**Playwright ist ohne Config- oder Befehlsänderung nicht über die Umgebung begrenzbar.** Der einzige Weg von außen
ist `--workers` am Befehl. `factory-verify` führt aber den Befehl aus `setup.json` unverändert aus. Mit
`--workers=2` schlugen in 60 s 8 Tests fehl, weil die E2E-Tests sich eine Datenbank teilen. `workers: 1` im
Zielrepo ist also Absicht.

## 7. Empfehlung für `factory-verify` (#135)

> Umgesetzt in #135 wie unten empfohlen, mit bewusst in Kauf genommener Erhöhung bei `Z ≥ 3` (offen benannt):
> siehe [docs/scheduler.md](scheduler.md), „Worker-Grenze in factory-verify“. Nach dem Review gilt zusätzlich:
> Die Variable wird **nur bei einer CPU-Zuteilung** gesetzt (`FACTORY_CPUS` oder `cpu.max`-Quote). Ohne Zuteilung
> (Quelle `sichtbar`) bleibt sie ungesetzt, und die Repo-Config gilt (Grund: Lauf b in Abschnitt 8). Nach der
> Kaltprüfung (#130) gilt außerdem: Die Erhöhung bei `Z ≥ 3` wird **nicht** mehr in Kauf genommen; gesetzt wird nur
> `VITEST_MAX_WORKERS=1` bei `Z < 3`, sonst nichts.

1. **`VITEST_MAX_WORKERS` setzen**, abgeleitet aus den zugeteilten CPUs `Z`:
   `VITEST_MAX_WORKERS = max(1, floor(Z) − 1)`. Das entspricht Vitests eigener Vorgabe.
   `Z` ist `FACTORY_CPUS`, das der Läufer bei gesetztem `containerCpus` mitgibt (#134, Kommazahl möglich).
   Fehlt die Variable, gilt die Quote aus `cpu.max`. Ohne beides (nur sichtbare CPUs) wird nichts gesetzt.
   Die Variable ist nachweislich wirksam. **Vorsicht:** Sie überschreibt
   `fileParallelism: false`. Bei `Z ≥ 3` würde sie in entscheidungs-eingang die Parallelität **erhöhen**
   (von 1 auf `Z − 1`). Bei 8 Plätzen auf 8 vCPU ist `Z = 1` → 1, das passt. #135 muss entscheiden, ob
   `factory-verify` die Variable bei `Z ≥ 3` nur setzt, wenn das Repo keinen sequenziellen Lauf verlangt,
   oder diese Erhöhung bewusst in Kauf nimmt.
2. **Für Playwright keine Variable**, es gibt keine. Im Ergebnis (`verify.json`) offen festhalten, dass die
   Playwright-Worker aus Config bzw. `50%` von `os.cpus().length` kommen. Für entscheidungs-eingang ist das
   `workers: 1`. Den Befehl aus `setup.json` nicht umschreiben.
3. **Die eigentliche Bremse ist `--cpus` (#134).** In diesem Zielrepo gibt es keine Worker mehr zu sparen.
   Nur eine CPU-Quote je Container begrenzt den ganzen Prozessbaum: Chromium, Next-Server, `next build`, `tsc`,
   Agent. Sie wirkt dank libuv 1.52.1 auch auf jede `availableParallelism()`-Vorgabe, etwa bei Vitest ohne
   `fileParallelism: false`. `--cpuset-cpus` nicht allein verwenden (siehe Spec #130).

## 8. Nachher: `factory-verify` mit Worker-Grenze (#136)

Gemessen am 2026-12-19 im selben Baucontainer wie vorher (8 CPUs sichtbar, `cpu.max` = `max`, kein Docker) auf
`entscheidungs-eingang` `a50c294`, mit derselben Zählweise (Abschnitt 4, `scripts/worker-zaehlung.ts`, 25 ms Takt).
Gemessen wurde **`factory-verify` selbst** (`image/bin/factory-verify` aus `factory/130`, Stand #135), nicht nur der
Testbefehl. Damit ein Lauf in die Zeit passt, lief er in einem lokalen Klon `/tmp/ee-fv` mit einem lokalen,
**nicht gepushten** Commit, der in `.factory/setup.json` nur den Check `test` behält und dessen Ausgabe in eine Datei
schreibt: `"test": "npm test > \"$FACTORY_WORK/test.log\" 2>&1"`. Der Testbefehl selbst (`npm test`) ist unverändert.

```bash
gh repo clone Budricks/entscheidungs-eingang /tmp/ee-fv && cd /tmp/ee-fv && git checkout a50c294 && npm ci
jq '.checks = {"test": "npm test > \"$FACTORY_WORK/test.log\" 2>&1"}' .factory/setup.json > /tmp/s.json \
  && mv /tmp/s.json .factory/setup.json && git commit -qam "Messung: nur test-Check (lokal)"
SF=/pfad/zu/software-factory
# a) zugeteilt 1 CPU (empfohlenes Profil 8 Plätze auf 8 Kernen, containerCpus 1)
mkdir -p /tmp/m/fv1 && FACTORY_CPUS=1 FACTORY_WORK=/tmp/m/fv1 node --experimental-strip-types $SF/scripts/worker-zaehlung.ts \
  --intervall 25 --max-sekunden 540 -- bash $SF/image/bin/factory-verify /tmp/ee-fv > /tmp/m/fv1.json
# b) ohne CPU-Grenze (containerCpus nicht gesetzt): Z aus nproc
mkdir -p /tmp/m/fv8 && env -u FACTORY_CPUS FACTORY_WORK=/tmp/m/fv8 node --experimental-strip-types $SF/scripts/worker-zaehlung.ts \
  --intervall 25 --max-sekunden 540 -- bash $SF/image/bin/factory-verify /tmp/ee-fv > /tmp/m/fv8.json
jq '.zaehlung.rollen["vitest-worker"]' /tmp/m/fv1.json /tmp/m/fv8.json; jq .parallelitaet /tmp/m/fv1/verify.json /tmp/m/fv8/verify.json
grep -c "Test timed out" /tmp/m/fv1/test.log /tmp/m/fv8/test.log
```

### Tabelle vorher / nachher

| | CPUs gesehen | CPUs zugeteilt (`Z`, Quelle) | Worker vorher | Worker nachher | Kommando |
|---|---|---|---|---|---|
| **Vitest**, Profil 8 Plätze (`containerCpus: 1`) | 8 (`nproc`, `availableParallelism`, `os.cpus`) | **1** (`FACTORY_CPUS`, hier als Variable gesetzt; eine `--cpus`-Quote war im Baucontainer nicht setzbar) | 1 gleichzeitig (Messung 2), 188 nacheinander | **1** gleichzeitig (Messung 2), 188 nacheinander; `VITEST_MAX_WORKERS=1` | a) oben |
| **Vitest**, ohne CPU-Grenze | 8 | **8** (`sichtbar`, `nproc`) | 1 gleichzeitig, 188 nacheinander | **7** gleichzeitig (Messung 9, siehe Messartefakt Abschnitt 4), 188 verschieden; `VITEST_MAX_WORKERS=7` (Stand vor der Review-Korrektur; jetzt ohne Zuteilung nicht gesetzt → Repo-Config, 1 Worker) | b) oben |
| **Playwright**, beide Fälle | 8 (`os.cpus().length`) | wie oben, wird von Playwright nicht gelesen | 1 Worker (`workers: 1`), bis 7 Chromium | **1** Worker (`using 1 worker`), bis 7 Chromium, 1 Next-Server; unverändert, `factory-verify` setzt nichts | Abschnitt 8, Playwright |

Ergebnisse der beiden `factory-verify`-Läufe (Rohdaten in `test-parallelitaet-messung.json`, Läufe `nachher-*`; Stand #135 vor der Review-Korrektur, `vitestMaxWorkers` damals als Text):

| Lauf | `verify.json` `parallelitaet` | Dauer `npm test` | Testdateien rot | **Zeitüberschreitungen** |
|---|---|---|---|---|
| a) `FACTORY_CPUS=1` | `cpus 1`, `FACTORY_CPUS`, `vitestMaxWorkers "1"`, `abgeleitet` | 211 s | 9 = 8 × `zsh` fehlt + 1 Messartefakt | **0** |
| b) ohne Grenze | `cpus 8`, `sichtbar`, `vitestMaxWorkers "7"`, `abgeleitet` | 67 s | 20 = 8 × `zsh` + 1 Messartefakt + 11 mit Fehlschlägen | **14** (`Test timed out in 5000ms`) |

- Die 8 roten `ausrollen*`-Dateien sind dieselben wie vorher: `zsh` fehlt im Baucontainer, das `.factory/Dockerfile`
  des Zielrepos bringt es im Betrieb mit.
- **Messartefakt:** `proj10-sicherheit.test.ts` prüft, dass `git diff` gegen `main` keine geschützte Datei zeigt, und
  schlägt hier nur wegen des lokalen Mess-Commits an `.factory/setup.json` fehl. Im echten Lauf gibt es diesen Commit nicht.
- **a) ist der empfohlene Betrieb** (8 Plätze, `containerCpus: 1`): 1 Worker wie vorher, keine Zeitüberschreitung.
  `factory-verify` erhöht hier nichts, es macht den bisherigen Wert nur ausdrücklich.
- **b) zeigt den Stand vor der Review-Korrektur:** Ohne CPU-Grenze
  leitete `factory-verify` damals 7 Worker ab. `VITEST_MAX_WORKERS` überschreibt `fileParallelism: false`, die Testdateien
  laufen parallel und **14 Tests reißen die 5-s-Grenze** (u. a. `durchstich-a3`, `uebernahme`, wie im Befund von #130),
  schon in einem einzelnen Lauf ohne weitere Plätze. Für entscheidungs-eingang ist ein Betrieb ohne `containerCpus`
  mit jenem Stand **schlechter als vorher**. **Korrigiert:** `factory-verify` setzt `VITEST_MAX_WORKERS` nur noch bei
  einer CPU-Zuteilung (`FACTORY_CPUS` oder `cpu.max`-Quote). Ohne Zuteilung meldet es `Z` (Quelle `sichtbar`), setzt
  die Variable aber nicht (`vitestMaxWorkers: null`, `vitestQuelle: "nicht-gesetzt"`); entscheidungs-eingang läuft dann
  mit seiner Config wie vorher mit 1 Worker. Lauf b wurde danach nicht neu gemessen; das Ergebnis folgt aus Abschnitt 6
  (ohne Variable gewinnt `fileParallelism: false`). Offen bleibt: Bei einer Zuteilung `Z ≥ 3` (2 Plätze auf 8 Kernen,
  `containerCpus: 4` → 3 Worker) erhöhte die Variable die Parallelität weiterhin. **Nach der Kaltprüfung korrigiert
  (#130):** `factory-verify` setzt nur noch `VITEST_MAX_WORKERS=1` und nur bei `Z < 3`; ab `Z = 3` bleibt die Variable
  ungesetzt und die Repo-Config gilt. Die Variable erhöht die Parallelität damit nie.
- Keine Testzeitgrenze wurde angehoben, kein Test übersprungen (die 222 `skipped` sind dieselben wie vorher,
  sie kommen aus den `zsh`-Dateien), kein Check abgeschwächt: `factory-verify` setzt nur die Umgebungsvariable.

### Playwright nachher

`factory-verify` setzt für Playwright nichts (es gibt keine Variable, Abschnitt 6) und ändert den Befehl nicht.
Stichprobe 180 s mit `FACTORY_CPUS=1`, wieder über `factory-verify` mit nur dem Check
`"e2e": "npm run test:e2e > \"$FACTORY_WORK/e2e.log\" 2>&1"` (lokaler Mess-Commit, `.next` aus dem Build vorhanden):

```bash
mkdir -p /tmp/m/pw1 && FACTORY_CPUS=1 FACTORY_WORK=/tmp/m/pw1 node --experimental-strip-types $SF/scripts/worker-zaehlung.ts \
  --intervall 200 --max-sekunden 180 -- bash $SF/image/bin/factory-verify /tmp/ee-fv1 > /tmp/m/pw1.json
jq '.zaehlung.rollen | map_values(.gleichzeitigMax)' /tmp/m/pw1.json; grep -E 'using|✘' /tmp/m/pw1/e2e.log
```

Ergebnis: `Running 660 tests using 1 worker`, gleichzeitig 1 `playwright-worker`, bis 7 `browser`, 1 `webserver`,
wie vorher. In 180 s 148 Tests grün, 0 rot, **0 Zeitüberschreitungen**. Ohne CPU-Grenze ist das Ergebnis für
Playwright dasselbe, weil keine Variable gelesen wird (Abschnitt 6); deshalb nur ein Lauf.

## 9. Nachweislauf bei mindestens 6 belegten Plätzen, Betreiber-Anleitung

### Warum nicht aus dem Bau-Lauf

Der Nachweis verlangt `factory-verify` auf entscheidungs-eingang in einem Job-Container, während mindestens 6 Plätze
belegt sind, mit `--cpus`-Grenze aus `containerCpus`. Das lässt sich aus einem Bau-Lauf nicht herstellen:

- Im Job-Container gibt es **kein Docker**. Weitere Job-Container, `--cpus` und `FACTORY_CPUS` vom Runner lassen sich
  hier weder starten noch setzen. Die cgroup dieses Containers hat `cpu.max = max`.
- Die **Belegung der Plätze** steuert der Runner auf dem Host, nicht ein Lauf. Produktiv gilt `maxParallel: 2`
  ([scheduler.md](scheduler.md#aktuelle-werte-produktiv-und-in-factoryconfigexamplejson)); mehr Plätze verlangen
  erst den Belastungsnachweis und die Freigabe des Betreibers (Zielprofil 8 / 2).
- Die **Nebenlast** auf dem Host ist von hier nicht kontrollierbar (Load 3–12 während der Messungen).

### Annäherung im Baucontainer (kein Nachweis)

**Das ist eine Annäherung, kein Nachweis:** Sie läuft ohne `--cpus`-Quote, ohne Agenten, Build und Browser in den
anderen „Plätzen“ und mit unkontrollierter Nebenlast auf dem Host.

Sechs `factory-verify`-Läufe gleichzeitig, je in einem eigenen lokalen Klon (`/tmp/ee-fv1` … `/tmp/ee-fv6`, Mess-Commit
wie in Abschnitt 8) mit `FACTORY_CPUS=1`, also `VITEST_MAX_WORKERS=1` je Lauf:

```bash
for i in 1 2 3 4 5 6; do mkdir -p /tmp/m/par/w$i
  (cd /tmp/ee-fv$i && FACTORY_CPUS=1 FACTORY_WORK=/tmp/m/par/w$i node --experimental-strip-types $SF/scripts/worker-zaehlung.ts \
     --intervall 100 --max-sekunden 450 -- bash $SF/image/bin/factory-verify /tmp/ee-fv$i > /tmp/m/par/w$i.json) &
done; wait
for i in 1 2 3 4 5 6; do grep -E '^ +Tests |Duration' /tmp/m/par/w$i/test.log; grep -c 'Test timed out' /tmp/m/par/w$i/test.log; done
```

| | je Lauf | Bemerkung |
|---|---|---|
| Vitest-Worker gleichzeitig | 1 (Messung 2) | 182–186 verschiedene je Lauf (100 ms Takt), zusammen 6 Forks auf 8 sichtbaren Kernen |
| Dauer `npm test` | 416–426 s | einzeln 211 s (Abschnitt 8 a) |
| **Zeitüberschreitungen** (`Test timed out in 5000ms`) | **5–9**, zusammen 43 | dazu in 3 Läufen `Hook timed out in 10000ms` in `backfill.test.ts` (18 Tests übersprungen) |
| Load (1 min) | bis 16,5 auf 8 Kernen | Host-Nebenlast eingeschlossen |

Am häufigsten betroffen: `uebernahme.test.ts` (11×) und `durchstich-a3.test.ts` (10×), dieselben Dateien wie im
Befund von #130. **Folgerung:** Die Worker-Grenze allein verhindert die Zeitüberschreitungen bei 6 gleichzeitigen Läufen
nicht. Die Last kommt nicht aus vielen Workern (es ist je Lauf nur einer), sondern aus dem Prozessbaum je Lauf
(Vitest-Hauptprozess mit bis zu 34 Threads, Fork, Datenbank) und der Nebenlast. Eine `--cpus 1`-Quote verteilt die
Kerne gerecht, macht aber keinen Lauf schneller. Ob entscheidungs-eingang unter echter Vollbelegung mit
`containerCpus: 1` ohne Zeitüberschreitung bleibt, ist **offen** und nur mit dem Nachweislauf unten zu klären.
Bleibt er rot, ist das ein Befund für eine Folge-Entscheidung außerhalb dieser Spec (z. B. Last je Lauf im Zielrepo
senken); Testzeitgrenzen anheben bleibt ausgeschlossen, die Zahl der Plätze bleibt 8.

### Betreiber-Anleitung: Nachweislauf auf dem echten Host

Voraussetzung: Der Host darf mindestens 6 Plätze fahren (`maxParallel ≥ 6`, Belastungsnachweis und Freigabe nach
[scheduler.md, Zielprofil 8 / 2](scheduler.md#zielprofil-8--2)), und das Job-Image enthält #134 und #135
(`runner:started` nennt die `imageRevision`). Kommandos für den Docker-Host der Factory; auf dem Mac Studio vor jedes
`docker` `--host "unix://$HOME/.colima/factory/docker.sock"` setzen (wie im [Belastungsbericht](belastungsbericht.md)).

1. **CPU-Grenze setzen:** `containerCpus` ist bis zu diesem Nachweislauf **aus**. Für den Lauf und danach gilt `1`,
   solange ein Repo `fileParallelism: false` hat (z. B. entscheidungs-eingang); kein errechneter Wert wie Kerne ÷
   `maxParallel` (`8/3` ergibt `2.6666666666666665`, das Docker mit „value is too precise“ ablehnt; der Runner
   ignoriert solche Werte mit `config:warning`):

   ```bash
   CFG=/etc/software-factory/config.json
   jq '.containerCpus = 1' "$CFG" > /tmp/c && mv /tmp/c "$CFG" && chmod 600 "$CFG"
   systemctl restart software-factory        # nicht zwingend, die Config wird je Durchlauf neu gelesen
   journalctl -u software-factory -n 50 | grep -E 'runner:started|config:warning'   # kein config:warning zu containerCpus
   ```

2. **Belegung bestätigen:** mindestens 6 laufende Job-Container, jeder mit 1 CPU und `FACTORY_CPUS=1`.

   ```bash
   docker ps --filter label=software-factory=1 --filter status=running --format '{{.Names}}' | tee /tmp/belegt.txt | wc -l   # ≥ 6
   for c in $(cat /tmp/belegt.txt); do
     echo "$c $(docker inspect "$c" --format 'NanoCpus={{.HostConfig.NanoCpus}}') $(docker inspect "$c" --format '{{json .Config.Env}}' | grep -o 'FACTORY_CPUS=[^"]*')"
   done   # erwartet je Zeile NanoCpus=1000000000 FACTORY_CPUS=1
   uptime   # Load festhalten
   ```

   Laufen weniger als 6, warten, bis genug Aufträge laufen, oder Läufe auf Issues anstoßen. Container, die vor der
   Änderung gestartet sind, haben noch keine Grenze (`NanoCpus=0`); sie zählen für die Belegung, aber erst nach ihrem
   Ende ist die Belegung vollständig begrenzt.

3. **`factory-verify` auf entscheidungs-eingang in einem Job-Container mit denselben Grenzen** starten, solange die
   Belegung aus Schritt 2 besteht. Das Projekt-Image von entscheidungs-eingang (mit `zsh` aus `.factory/Dockerfile`)
   nimmt man von einem laufenden oder früheren Container des Repos, sonst das Basis-Image:

   ```bash
   IMG=$(docker ps -a --filter label=sf.repo=Budricks/entscheidungs-eingang --format '{{.Image}}' | head -1)
   IMG=${IMG:-software-factory-job:latest}
   MEM=$(jq -r .containerMemory /etc/software-factory/config.json)
   OUT=$HOME/nachweis-130-$(date +%Y%m%d-%H%M%S); mkdir -m 777 "$OUT"
   GH_TOKEN=$(gh auth token) docker run --rm --name sf-nachweis-130 \
     --cpus 1 -e FACTORY_CPUS=1 --memory "$MEM" --memory-swap "$MEM" --pids-limit 4096 --shm-size 1g \
     -e GH_TOKEN -v "$OUT:/work" --entrypoint bash "$IMG" -lc '
       gh repo clone Budricks/entscheidungs-eingang /work/repo && cd /work/repo &&
       bash -lc "$(jq -r .install .factory/setup.json)" &&
       factory-verify; echo "factory-verify Exit $?"' 2>&1 | tee "$OUT/ausgabe.log"
   ```

   Während des Laufs in einem zweiten Terminal die Belegung erneut prüfen (Schritt 2, `wc -l` ≥ 6, der
   Nachweis-Container zählt nicht mit, da er kein `software-factory`-Label trägt).

4. **Ergebnis prüfen:**

   ```bash
   jq '{ok, parallelitaet, checks: [.results[] | {name, exit}]}' "$OUT/verify.json"
   jq -r '.results[].tail' "$OUT/verify.json" | grep -cE 'Test timed out|Timeout .* exceeded'   # erwartet 0
   grep -E 'CPUs: |bestanden|fehlgeschlagen' "$OUT/ausgabe.log"
   ```

   Bestanden, wenn `ok: true`, `parallelitaet` `{"cpus": 1, "cpuQuelle": "FACTORY_CPUS", "vitestMaxWorkers": 1, …}`
   und keine Zeitüberschreitung. Da `retries: 0` (Playwright) und keine Vitest-Wiederholungen gesetzt sind, wäre jede
   Zeitüberschreitung ein roter Check; `ok: true` schließt sie also aus.

5. **Festhalten** als Kommentar an Spec #130 (bzw. dem Folge-Issue), mit: Datum, Host, `imageRevision`, Ausgabe von
   Schritt 2 (Containerliste, `NanoCpus`, `uptime`), Ausgabe von Schritt 4, Dauer je Check. Bei Rot: Name der Tests
   mit Zeitüberschreitung und Load. Die Einstellung `containerCpus` bleibt gesetzt; der Rückweg ist
   `jq 'del(.containerCpus)'` auf dieselbe Datei.
