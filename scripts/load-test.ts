// Belastungsnachbau für 2/4/8 Agent-Plätze (Ticket #18, Spec #4).
//
//   node --experimental-strip-types scripts/load-test.ts [--levels 2,4,8] [--workload standard|tiny]
//        [--jobs-per-slot 2] [--job-mb N] [--sub-mb N] [--sub-agents N] [--out datei.json]
//
// Je Stufe startet das Skript doppelt so viele synthetische Jobs wie Plätze. Welche Jobs wann starten, entscheidet
// der echte Planer `plan()` aus runner/scheduler.ts (globales Limit = Stufe, höchstens 2 je Repo). Jeder Job ist ein
// eigener Node-Prozess mit repräsentativer Test-/Build-Arbeit: Arbeitsspeicher belegen, viele Dateien schreiben und
// lesen („Checkout/Build“), CPU-Arbeit („Tests“) und parallele Unterprozesse als Stellvertreter für Unteragenten.
//
// Keine Netz- oder Modellaufrufe, keine Produktionsdaten: Die Jobs arbeiten nur mit Zufallsdaten in einem frischen
// Temp-Verzeichnis. Gemessen wird der Prozessbaum des Skripts über /proc und, falls lesbar, die cgroup des Containers.
// Das ist KEIN Nachweis für echte Docker-Container auf dem Produktionshost (siehe docs/belastungsbericht.md).

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { plan, type Candidate } from "../runner/scheduler.ts";

type Workload = { jobMb: number; subMb: number; subAgents: number; files: number; fileKb: number; cpuRounds: number; holdMs: number };
const WORKLOADS: Record<string, Workload> = {
  // Grob an einem Agent-Lauf orientiert (Hauptprozess + Build + Unteragenten), aber bewusst synthetisch.
  standard: { jobMb: 384, subMb: 192, subAgents: 3, files: 3000, fileKb: 8, cpuRounds: 30000, holdMs: 0 },
  // holdMs: Mindestlaufzeit je Prozess, damit die Stichproben (alle 100 ms) auch kurze Läufe sicher erfassen.
  tiny: { jobMb: 8, subMb: 4, subAgents: 2, files: 20, fileKb: 1, cpuRounds: 5, holdMs: 1500 },
};

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };

// ---------- Rollen der Kindprozesse ----------

/** Belegt Speicher wirklich (jede Seite beschrieben), damit er als RSS zählt. */
function holdMemory(mb: number): Buffer[] {
  const chunks: Buffer[] = [];
  for (let i = 0; i < mb; i++) { const b = Buffer.allocUnsafe(1024 * 1024); b.fill(i & 0xff); chunks.push(b); }
  return chunks;
}

/** CPU-Arbeit wie ein Testlauf: wiederholt 1 MiB hashen. */
function burnCpu(rounds: number, seed: Buffer): string {
  let h = seed;
  const block = Buffer.alloc(1024 * 1024, 7);
  for (let i = 0; i < rounds; i++) { h.copy(block); h = createHash("sha256").update(block).digest(); }
  return h.toString("hex");
}

/** Datei-I/O wie Checkout und Build: viele kleine Dateien schreiben, wieder lesen, prüfsummieren. */
function fileWork(dir: string, files: number, fileKb: number): number {
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < files; i++) writeFileSync(join(dir, `f${i}.txt`), randomBytes(fileKb * 1024));
  let bytes = 0;
  for (const f of readdirSync(dir)) bytes += readFileSync(join(dir, f)).length;
  return bytes;
}

function usage() {
  const cpu = process.cpuUsage();
  return { cpuSeconds: (cpu.user + cpu.system) / 1e6, maxRssBytes: process.resourceUsage().maxRSS * 1024 };
}

const hold = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function runSub(w: Workload, dir: string) {
  const until = Date.now() + w.holdMs;
  const mem = holdMemory(w.subMb);
  burnCpu(Math.ceil(w.cpuRounds / 2), randomBytes(32));
  fileWork(dir, Math.ceil(w.files / 4), w.fileKb);
  await hold(until - Date.now());
  process.stdout.write(JSON.stringify({ ...usage(), held: mem.length }) + "\n");
}

async function runJob(w: Workload, dir: string) {
  const until = Date.now() + w.holdMs;
  const subs = Array.from({ length: w.subAgents }, (_, i) => runChild(["--role", "sub", "--dir", join(dir, `sub${i}`)], w));
  const mem = holdMemory(w.jobMb);
  const bytes = fileWork(join(dir, "src"), w.files, w.fileKb);
  burnCpu(w.cpuRounds, randomBytes(32));
  const results = await Promise.all(subs);
  await hold(until - Date.now());
  const failed = results.filter((r) => r.code !== 0).length;
  const own = usage();
  const subCpu = results.reduce((s, r) => s + (r.report?.cpuSeconds ?? 0), 0);
  process.stdout.write(JSON.stringify({ cpuSeconds: own.cpuSeconds + subCpu, maxRssBytes: own.maxRssBytes, failedSubs: failed, bytes, held: mem.length }) + "\n");
  process.exitCode = failed ? 1 : 0;
}

type ChildResult = { code: number | null; signal: NodeJS.Signals | null; report?: { cpuSeconds: number; maxRssBytes: number; failedSubs?: number }; pid?: number };

function runChild(args: string[], w: Workload, onSpawn?: (pid: number) => void): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", import.meta.filename, ...args, "--workload-json", JSON.stringify(w)],
      { stdio: ["ignore", "pipe", "inherit"] });
    if (child.pid) onSpawn?.(child.pid);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => resolve({ code: -1, signal: null }));
    child.on("close", (code, signal) => {
      let report;
      try { report = JSON.parse(out.trim().split("\n").pop() ?? ""); } catch {}
      resolve({ code, signal, report, pid: child.pid });
    });
  });
}

// ---------- Messung ----------

const read = (p: string) => { try { return readFileSync(p, "utf8").trim(); } catch { return null; } };
const PAGE = 4096;

/** Alle Nachfahren eines Prozesses mit ihrem RSS (aus /proc/<pid>/stat). */
function processTree(root: number): { count: number; rssBytes: number } {
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    const stat = read(`/proc/${e}/stat`);
    if (!stat) continue;
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // ab Feld 3 (state)
    const ppid = Number(f[1]);
    children.set(ppid, [...(children.get(ppid) ?? []), Number(e)]);
    rss.set(Number(e), Number(f[21]) * PAGE);
  }
  let count = 0, rssBytes = 0;
  const stack = [...(children.get(root) ?? [])];
  while (stack.length) {
    const p = stack.pop()!;
    count++; rssBytes += rss.get(p) ?? 0;
    stack.push(...(children.get(p) ?? []));
  }
  return { count, rssBytes };
}

function procStatCpu(): { busy: number; total: number } {
  const line = (read("/proc/stat") ?? "").split("\n")[0].split(/\s+/).slice(1).map(Number);
  const total = line.reduce((a, b) => a + b, 0);
  const idle = (line[3] ?? 0) + (line[4] ?? 0);
  return { busy: total - idle, total };
}

const cg = (f: string) => read(`/sys/fs/cgroup/${f}`);
const cgNum = (f: string) => { const v = cg(f); return v === null || v === "max" ? null : Number(v); };
const oomKills = () => { const m = /oom_kill (\d+)/.exec(cg("memory.events") ?? ""); return m ? Number(m[1]) : null; };
const cgCpuUsec = () => { const m = /usage_usec (\d+)/.exec(cg("cpu.stat") ?? ""); return m ? Number(m[1]) : null; };

function environment() {
  return {
    nproc: cpus().length,
    cpuModel: cpus()[0]?.model ?? null,
    memTotalBytes: totalmem(),
    node: process.version,
    kernel: read("/proc/sys/kernel/osrelease"),
    cgroup: {
      memoryMax: cg("memory.max"), memorySwapMax: cg("memory.swap.max"), cpuMax: cg("cpu.max"), pidsMax: cg("pids.max"),
      memoryCurrentAtStart: cgNum("memory.current"),
    },
    ulimitProcesses: read("/proc/self/limits")?.split("\n").find((l) => l.startsWith("Max processes"))?.replace(/\s+/g, " ") ?? null,
    containerPidsLimitInRunner: 4096, // runner/main.ts agentLimits: --pids-limit 4096 je Container
    loadavgAtStart: loadavg(),
  };
}

// ---------- Eine Stufe über den Planer fahren ----------

type Job = Candidate & { id: number };

async function runLevel(slots: number, w: Workload, jobsPerSlot: number, base: string) {
  const perRepo = 2;
  const repoCount = Math.ceil(slots / perRepo) + 1; // ein Repo mehr als nötig, damit der Planer wirklich wählen muss
  const repos = Array.from({ length: repoCount }, (_, i) => `synthetic/repo-${i + 1}`);
  // Reihum verteilt (vorne liegende Repos bekommen ggf. einen Auftrag mehr); alle Aufträge sind von Anfang an
  // startfähig, damit jede Stufe ihre Plätze auch füllen kann und nicht an einem einzelnen Projektlimit hängt.
  const total = slots * jobsPerSlot;
  let pending: Job[] = Array.from({ length: total }, (_, i) => ({ id: i + 1, issue: i + 1, repo: repos[i % repoCount] }));
  const running: Job[] = [];
  const lastStarted: Record<string, string> = {};
  let maxConcurrent = 0, maxPerRepo = 0, seq = 0, startedOrder: string[] = [], waitReasons = { "global-limit": 0, "repo-limit": 0, "next-round": 0, dependency: 0 };
  const results: (ChildResult & { job: Job; seconds: number })[] = [];

  const oomBefore = oomKills();
  const cgCpuBefore = cgCpuUsec();
  const cpuBefore = procStatCpu();
  const samples: { rss: number; procs: number; cgMem: number | null; cgTasks: number | null }[] = [];
  const sample = () => { const t = processTree(process.pid); samples.push({ rss: t.rssBytes, procs: t.count, cgMem: cgNum("memory.current"), cgTasks: cgNum("pids.current") }); };
  const timer = setInterval(sample, 100);
  const t0 = performance.now();

  await new Promise<void>((done) => {
    const dispatch = () => {
      const p = plan({ repos, candidates: pending, running, maxParallel: slots, maxParallelPerRepo: perRepo, lastStarted });
      for (const w of p.waiting) waitReasons[w.reason]++;
      for (const job of p.start) {
        pending = pending.filter((j) => j.id !== job.id);
        running.push(job);
        lastStarted[job.repo] = String(++seq).padStart(8, "0"); // monoton steigend wie eine ISO-Zeit
        startedOrder.push(`${job.repo}#${job.issue}`);
        const started = performance.now();
        runChild(["--role", "job", "--dir", join(base, `job${job.id}`)], w).then((r) => {
          results.push({ ...r, job, seconds: (performance.now() - started) / 1000 });
          running.splice(running.indexOf(job), 1);
          if (pending.length === 0 && running.length === 0) done(); else dispatch();
        });
      }
      maxConcurrent = Math.max(maxConcurrent, running.length);
      for (const r of repos) maxPerRepo = Math.max(maxPerRepo, running.filter((j) => j.repo === r).length);
    };
    dispatch();
  });

  clearInterval(timer);
  sample();
  const wall = (performance.now() - t0) / 1000;
  const cpuAfter = procStatCpu();
  const cgCpuAfter = cgCpuUsec();
  const oomAfter = oomKills();
  const rss = samples.map((s) => s.rss).filter((v) => v > 0);
  const cgMem = samples.map((s) => s.cgMem).filter((v): v is number => v !== null);
  const failed = results.filter((r) => r.code !== 0);
  const jobSeconds = results.map((r) => r.seconds).sort((a, b) => a - b);
  const jobCpu = results.reduce((s, r) => s + (r.report?.cpuSeconds ?? 0), 0);
  const pidsMax = cgNum("pids.max");
  const cgTasks = samples.flatMap((s) => s.cgTasks === null ? [] : [s.cgTasks]);
  const peakProcs = Math.max(...samples.map((s) => s.procs));

  return {
    slots, maxParallelPerRepo: perRepo, repos: repoCount,
    workload: w,
    jobs: {
      total, completed: results.length - failed.length, failed: failed.length,
      killedBySignal: failed.filter((r) => r.signal).map((r) => r.signal),
      failedSubAgents: results.reduce((s, r) => s + (r.report?.failedSubs ?? 0), 0),
      oomKills: oomBefore !== null && oomAfter !== null ? oomAfter - oomBefore : null,
      oomSource: oomBefore !== null && oomAfter !== null ? "cgroup memory.events oom_kill" : null,
    },
    scheduler: { maxConcurrent, maxConcurrentPerRepo: maxPerRepo, startOrder: startedOrder, waitingObservations: waitReasons },
    runtime: {
      wallSeconds: round(wall), jobsPerMinute: round((results.length / wall) * 60),
      jobSecondsMin: round(jobSeconds[0] ?? 0), jobSecondsMedian: round(jobSeconds[Math.floor(jobSeconds.length / 2)] ?? 0),
      jobSecondsMax: round(jobSeconds.at(-1) ?? 0),
    },
    cpu: {
      jobCpuSeconds: round(jobCpu),
      avgCoresUsedByJobs: round(jobCpu / wall),
      hostBusyPercent: round((100 * (cpuAfter.busy - cpuBefore.busy)) / Math.max(1, cpuAfter.total - cpuBefore.total)),
      cgroupAvgCores: cgCpuBefore !== null && cgCpuAfter !== null ? round((cgCpuAfter - cgCpuBefore) / 1e6 / wall) : null,
    },
    memory: {
      avgTreeRssBytes: Math.round(rss.reduce((a, b) => a + b, 0) / Math.max(1, rss.length)),
      peakTreeRssBytes: Math.max(0, ...rss),
      peakSingleProcessMaxRssBytes: Math.max(0, ...results.map((r) => r.report?.maxRssBytes ?? 0)),
      cgroupPeakCurrentBytes: cgMem.length ? Math.max(...cgMem) : null,
      samples: samples.length,
    },
    processes: { peak: peakProcs, cgroupPeakTasks: cgTasks.length ? Math.max(...cgTasks) : null, pidsMax, containerPidsLimitInRunner: 4096 },
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

async function main() {
  const role = arg("--role");
  const wJson = arg("--workload-json");
  if (role === "job" || role === "sub") {
    const w = JSON.parse(wJson!) as Workload;
    const dir = arg("--dir")!;
    if (role === "sub") await runSub(w, dir); else await runJob(w, dir);
    return;
  }

  const levels = (arg("--levels") ?? "2,4,8").split(",").map(Number).filter((n) => n > 0);
  const preset = WORKLOADS[arg("--workload") ?? "standard"];
  if (!preset) throw new Error(`Unbekannte Last: ${arg("--workload")}`);
  const num = (n: string) => (arg(n) !== undefined ? Number(arg(n)) : undefined);
  const w: Workload = { ...preset, ...(num("--job-mb") !== undefined && { jobMb: num("--job-mb")! }),
    ...(num("--sub-mb") !== undefined && { subMb: num("--sub-mb")! }), ...(num("--sub-agents") !== undefined && { subAgents: num("--sub-agents")! }) };
  const jobsPerSlot = num("--jobs-per-slot") ?? 2;
  const out = arg("--out");

  const result = { startedAt: new Date().toISOString(), environment: environment(), levels: [] as unknown[] };
  for (const slots of levels) {
    const base = mkdtempSync(join(tmpdir(), `sf-load-${slots}-`));
    try {
      process.stderr.write(`Stufe ${slots}: ${slots * jobsPerSlot} Jobs …\n`);
      const level = await runLevel(slots, w, jobsPerSlot, base);
      result.levels.push(level);
      if (level.jobs.failed || level.jobs.oomKills) { process.exitCode = 1; break; }
      process.stderr.write(`Stufe ${slots}: ${level.runtime.wallSeconds}s, Spitze ${(level.memory.peakTreeRssBytes / 2 ** 30).toFixed(2)} GiB, ` +
        `${level.cpu.avgCoresUsedByJobs} Kerne, ${level.jobs.failed} Fehler\n`);
    } finally {
      if (existsSync(base)) rmSync(base, { recursive: true, force: true });
    }
  }
  const json = JSON.stringify(result, null, 2);
  if (out) writeFileSync(out, json + "\n"); else process.stdout.write(json + "\n");
}

await main();
