// worker-zaehlung: zählt Test-Worker (Vitest, Playwright) eines Testlaufs im Job-Container
// und hält fest, wie viele CPUs der Container sieht. Zählweise und Befund: docs/test-parallelitaet.md
//
//   node --experimental-strip-types scripts/worker-zaehlung.ts [--intervall 200] [--max-sekunden 600] -- npm test
//
// Startet den Befehl im aktuellen Ordner, liest alle --intervall ms den Prozessbaum aus /proc
// (Prozesse und ihre Threads) und schreibt am Ende JSON auf stdout. Die Ausgabe des Befehls geht nach stderr.
// Mit --max-sekunden wird der Lauf danach abgebrochen (Stichprobe, „abgebrochen“: true).

import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";

export type Rolle =
  | "vitest-haupt" | "vitest-worker" | "vitest-watchdog"
  | "playwright-haupt" | "playwright-worker" | "browser" | "webserver" | "andere";

/** Rolle eines Prozesses aus seiner Kommandozeile (`/proc/<pid>/cmdline`, Nullbytes als Leerzeichen). */
export function rolle(cmdline: string): Rolle {
  if (/vitest\/dist\/workers\/(vm)?forks\.js/.test(cmdline)) return "vitest-worker";
  if (/^vitest-watchdog\b/.test(cmdline) || cmdline.includes("vitest/dist/workers/watchdog.js")) return "vitest-watchdog";
  if (/(^|\/)vitest(\.mjs)?( |$)/.test(cmdline)) return "vitest-haupt";
  if (cmdline.includes("playwright/lib/worker/workerProcessEntry.js")) return "playwright-worker";
  if (/(^|\/)playwright(\.js)? test\b/.test(cmdline)) return "playwright-haupt";
  if (/\/ms-playwright\/|(^|\/)(chrome|chromium|chrome-headless-shell|headless_shell)( |$)/.test(cmdline)) return "browser";
  if (/^next-server\b/.test(cmdline)) return "webserver";
  return "andere";
}

/** Ein Prozess in einer Stichprobe; `threads` sind die Thread-Namen aus `/proc/<pid>/task/<tid>/comm`. */
export type Prozess = { pid: number; cmdline: string; threads: string[] };

/** Je Rolle: höchstens gleichzeitig laufende Prozesse, verschiedene PIDs über den ganzen Lauf,
 *  höchste Thread-Summe in einer Stichprobe und höchste Zahl von Node-Worker-Threads (`WorkerThread`). */
export type Zahlen = { gleichzeitigMax: number; verschiedenGesamt: number; threadsMax: number; workerThreadsMax: number };
export type Auswertung = { stichproben: number; rollen: Partial<Record<Rolle, Zahlen>> };

export function auswerten(stichproben: Prozess[][]): Auswertung {
  const rollen: Partial<Record<Rolle, Zahlen>> = {};
  const pids = new Map<Rolle, Set<number>>();
  for (const probe of stichproben) {
    const jetzt = new Map<Rolle, { prozesse: number; threads: number; worker: number }>();
    for (const p of probe) {
      const r = rolle(p.cmdline);
      const j = jetzt.get(r) ?? { prozesse: 0, threads: 0, worker: 0 };
      j.prozesse++; j.threads += p.threads.length; j.worker += p.threads.filter((t) => t === "WorkerThread").length;
      jetzt.set(r, j);
      pids.set(r, (pids.get(r) ?? new Set()).add(p.pid));
    }
    for (const [r, j] of jetzt) {
      const z = rollen[r] ?? { gleichzeitigMax: 0, verschiedenGesamt: 0, threadsMax: 0, workerThreadsMax: 0 };
      rollen[r] = {
        gleichzeitigMax: Math.max(z.gleichzeitigMax, j.prozesse), verschiedenGesamt: pids.get(r)!.size,
        threadsMax: Math.max(z.threadsMax, j.threads), workerThreadsMax: Math.max(z.workerThreadsMax, j.worker),
      };
    }
  }
  return { stichproben: stichproben.length, rollen };
}

/** CPU-Quote aus cgroup-v2 `cpu.max` („<quota> <periode>“) in CPUs; `max` oder unlesbar → null (unbegrenzt). */
export function cpuQuote(cpuMax: string): number | null {
  const m = /^(\d+)\s+(\d+)/.exec(cpuMax.trim());
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null;
}

const lies = (pfad: string): string | null => { try { return readFileSync(pfad, "utf8"); } catch { return null; } };

/** Was der Container an CPUs sieht, mit Node- und libuv-Fassung. */
export function umgebung() {
  const cpuMax = lies("/sys/fs/cgroup/cpu.max")?.trim() ?? null;
  return {
    nproc: Number(spawnSync("nproc", { encoding: "utf8" }).stdout.trim()) || null,
    availableParallelism: availableParallelism(),
    cpusLength: cpus().length,
    cgroupCpuMax: cpuMax,
    cgroupCpuQuote: cpuMax ? cpuQuote(cpuMax) : null,
    cpusetEffektiv: lies("/sys/fs/cgroup/cpuset.cpus.effective")?.trim() ?? null,
    versionen: { node: process.versions.node, uv: process.versions.uv },
    VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? null,
  };
}

/** Alle Nachfahren von `wurzel` (einschließlich) mit Kommandozeile und Thread-Namen. */
function prozessbaum(wurzel: number): Prozess[] {
  const eltern = new Map<number, number[]>();
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    const stat = lies(`/proc/${e}/stat`);
    if (!stat) continue;
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    eltern.set(ppid, [...(eltern.get(ppid) ?? []), Number(e)]);
  }
  const ergebnis: Prozess[] = [];
  const offen = [wurzel];
  while (offen.length) {
    const pid = offen.pop()!;
    const cmdline = lies(`/proc/${pid}/cmdline`);
    if (cmdline === null) continue;
    let threads: string[] = [];
    try { threads = readdirSync(`/proc/${pid}/task`).map((t) => lies(`/proc/${pid}/task/${t}/comm`)?.trim() ?? ""); } catch { /* schon beendet */ }
    ergebnis.push({ pid, cmdline: cmdline.replace(/\0/g, " ").trim(), threads });
    offen.push(...(eltern.get(pid) ?? []));
  }
  return ergebnis;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  const trenner = args.indexOf("--");
  const befehl = trenner >= 0 ? args.slice(trenner + 1) : [];
  const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 && (trenner < 0 || i < trenner) ? Number(args[i + 1]) : undefined; };
  if (!befehl.length) {
    console.error("Aufruf: worker-zaehlung.ts [--intervall ms] [--max-sekunden s] -- <befehl …>");
    process.exit(2);
  }
  const intervall = opt("--intervall") ?? 200, maxSekunden = opt("--max-sekunden") ?? 0;
  const start = Date.now();
  const kind = spawn(befehl[0], befehl.slice(1), { stdio: ["ignore", 2, 2], detached: true });
  const stichproben: Prozess[][] = [];
  const probe = () => { const p = prozessbaum(kind.pid!); if (p.length) stichproben.push(p); };
  const takt = setInterval(probe, intervall);
  let abgebrochen = false;
  const grenze = maxSekunden > 0 ? setTimeout(() => {
    abgebrochen = true;
    // Auch Nachfahren in eigener Prozessgruppe (Playwright startet den Webserver abgesetzt)
    const ziele = [-kind.pid!, ...prozessbaum(kind.pid!).map((p) => p.pid)];
    const sende = (signal: NodeJS.Signals) => { for (const z of ziele) try { process.kill(z, signal); } catch { /* schon weg */ } };
    sende("SIGTERM");
    setTimeout(() => sende("SIGKILL"), 3000).unref();
  }, maxSekunden * 1000) : undefined;
  probe();
  kind.on("exit", (code, signal) => {
    clearInterval(takt); clearTimeout(grenze);
    console.log(JSON.stringify({
      befehl: befehl.join(" "), intervallMs: intervall, dauerSek: Math.round((Date.now() - start) / 100) / 10,
      exitCode: code, signal, abgebrochen, umgebung: umgebung(), zaehlung: auswerten(stichproben),
    }, null, 2));
  });
}
