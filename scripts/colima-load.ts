// Betreiberwerkzeug für eine bestehende lokale Colima-VM. Keine Runner-Steuerung.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { cpus, homedir, tmpdir, totalmem } from 'node:os';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { counter } from './colima-load-job.ts';
import { diagnostic, failureLimit } from './colima-test-reporter.ts';

const GiB = 2 ** 30;
const perJob = 2.5 * GiB;
const wallSeconds = 240;
const label = 'sf.load-test';
const isId = (s: string) => /^[0-9a-f]{64}$/.test(s);
const uuid = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/;
type Container = { ID: string; Names: string; Labels: string; State: string };
type Meter = { bytes: number; cores: number; pressure: number; swapOut: number; cpu: number[] };
export type Sample = { mac: Meter & { freeListBytes: number }; vm: Meter & { availableBytes: number; oom: number; boot: string };
  containers: Container[]; at?: string };
type Job = { id: string; start: number; end: number; tests: { tests: number; pass: number; fail: number; skipped: number };
  cpuUsec: number; memoryPeak: number; pidsPeak: number; oom: number; memoryHits: number; pidsHits: number; syntheticJobs: number };

export function activeFactory(labels: Record<string, string>) {
  return labels['software-factory'] === '1' || labels['sf.improve'] === '1' || labels['sf.netcheck'] === '1' || labels.name === 'sf-improve';
}
const labelsOf = (s: string) => Object.fromEntries(s.split(',').map(label => label.split('=', 2)));

export function guard(s: Sample, base: Sample, starting: number) {
  if (s.containers.some(c => activeFactory({ ...labelsOf(c.Labels), name: c.Names }))) throw new Error('Factory-/Improve-/Netzcheck-Container aktiv');
  if (s.vm.boot !== base.vm.boot || s.vm.bytes !== base.vm.bytes || s.vm.cores !== base.vm.cores) throw new Error('VM gewechselt');
  if (s.mac.bytes < 64 * GiB || s.mac.cores < 16 || s.vm.bytes < 26 * GiB || s.vm.cores < 8) throw new Error('Host-/VM-Profil kleiner als dokumentiert');
  if (s.mac.pressure !== 1 || s.vm.pressure > 1) throw new Error('Speicherdruck auf macOS oder VM');
  if (s.vm.availableBytes < 3 * GiB + starting * perJob) throw new Error('VM-RAM-Reserve unzureichend');
  if (s.vm.oom !== base.vm.oom || s.vm.swapOut !== base.vm.swapOut || s.mac.swapOut !== base.mac.swapOut) throw new Error('OOM-/Swap-Zähler verändert');
}

// Normaler Speicherdruck belegt keine quantifizierbare Hostreserve. Ohne getrennte
// Betreiberentscheidung für dieses überwachte Testfenster darf kein Container starten.
export function requireHostWindow(accepted: boolean) {
  if (!accepted) throw new Error('Hostreserve nicht quantifizierbar: separates überwachtes Testfenster bestätigen (siehe Belastungsbericht)');
}

function checkJob(j: Job) {
  if (j.syntheticJobs !== 1 || j.tests?.fail !== 0 || !Number.isSafeInteger(j.tests.pass) || j.tests.pass <= 0 ||
      !Number.isSafeInteger(j.tests.skipped) || j.tests.skipped < 0 || j.tests.tests !== j.tests.pass + j.tests.skipped ||
      ![j.cpuUsec, j.memoryPeak, j.pidsPeak, j.start, j.end].every(v => Number.isSafeInteger(v) && v > 0) || j.end <= j.start ||
      j.memoryPeak >= perJob || j.pidsPeak >= 4096 || j.oom !== 0 || j.memoryHits !== 0 || j.pidsHits !== 0) {
    throw new Error(`Job oder Grenzmessung nicht bestanden: ${j.id}`);
  }
}

export function proveWave(jobs: Job[], n: number) {
  if (jobs.length !== n || new Set(jobs.map(j => j.id)).size !== n) throw new Error('Falsche Anzahl eindeutiger Container');
  jobs.forEach(checkJob);
  const overlapMs = Math.min(...jobs.map(j => j.end)) - Math.max(...jobs.map(j => j.start));
  if (overlapMs < 1000) throw new Error('Gleichzeitige Arbeit nicht nachgewiesen');
  return overlapMs;
}

const stageShell = `
set -eu
mkdir /tmp/src
cd /tmp/src
tar -xf -
if [ "$1" = probe ]; then
  for tool in git jq mkfifo; do command -v "$tool" >/dev/null; done
  ((BASH_VERSINFO[0] > 4 || BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4))
else
  printf 'bereit\\n'
  while [ ! -f /tmp/sf-load-release ]; do sleep 0.2; done
fi
exec node --experimental-strip-types scripts/colima-load-job.ts "$1"
`;

export function containerArgs(image: string, token: string, name: string, probe: boolean) {
  return ['create', '-i', '--pull=never', '--name', name, '--label', `${label}=${token}`, '--log-driver=json-file',
    '--log-opt=max-size=1m', '--no-healthcheck', '--read-only', '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--user=1001:1001', '--memory=2560m', '--memory-swap=2560m', '--pids-limit=4096', '--cgroupns=private', '--shm-size=1g',
    // Docker setzt tmpfs sonst auf noexec. Die archivierten Werkzeuge und von Tests erzeugten Attrappen müssen direkt laufen.
    '--tmpfs', '/tmp:rw,nosuid,nodev,exec,size=768m,mode=1777', '--entrypoint=/usr/bin/env', image,
    '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp', 'TMPDIR=/tmp', 'LANG=C', 'timeout', '--kill-after=5s', `${probe ? 30 : wallSeconds}s`,
    'bash', '-c', stageShell, 'sf-load', probe ? 'probe' : 'job'];
}

const env = { PATH: process.env.PATH, HOME: homedir(), LANG: 'C', LC_ALL: 'C' };
function command(bin: string, args: string[], timeout = 6500, input?: Buffer) {
  return new Promise<Buffer>((ok, fail) => {
    const child = execFile(bin, args, { env, timeout, encoding: 'buffer', maxBuffer: 32 * 2 ** 20 }, (err, out, stderr) => {
      if (!err) { ok(out); return; }
      const verb = bin === 'docker' ? args[4] : args[0];
      const details = bin === 'docker' && ['start', 'inspect', 'logs'].includes(verb) ? '' : ` ${stderr.toString().slice(-2000)}`;
      fail(new Error(`${bin} ${verb}: ${err.code ?? err.signal ?? 'Fehler'}${details}`));
    });
    child.stdin?.on('error', () => { /* Exitstatus/Protokoll entscheiden, auch bei EPIPE. */ });
    child.stdin?.end(input);
  });
}

export function isolatedDocker(socket: string, run = command) {
  const config = mkdtempSync(join(tmpdir(), 'sf-load-docker-'));
  const close = () => rmSync(config, { recursive: true, force: true });
  try { writeFileSync(join(config, 'config.json'), '{}\n', { flag: 'wx', mode: 0o600 }); }
  catch (err) { close(); throw err; }
  return { close, run: async (args: string[], timeout?: number, input?: Buffer) =>
    (await run('docker', ['--config', config, '--host', `unix://${socket}`, ...args], timeout, input)).toString().trim() };
}
const match = (text: string, re: RegExp, source: string) => {
  const m = re.exec(text);
  if (!m) throw new Error(`Messquelle unlesbar: ${source}`);
  return m;
};

export function parseMac(v: string, pressure: string, bytes: number, cores: ReturnType<typeof cpus>): Sample['mac'] {
  const page = Number(match(v, /page size of (\d+) bytes/, 'vm_stat Seitengröße')[1]);
  const pages = (name: string) => Number(match(v, new RegExp(`^${name}:\\s+(\\d+)\\.$`, 'm'), name)[1]);
  return { bytes, cores: cores.length, freeListBytes: page * pages('Pages free'), pressure: counter(`pressure ${pressure}`, 'pressure'),
    swapOut: pages('Swapouts'), cpu: cores.reduce(([total, idle], { times }) => [total + Object.values(times).reduce((a, b) => a + b, 0), idle + times.idle], [0, 0]) };
}

export function parseVM(v: string): Sample['vm'] {
  const kib = (name: string) => Number(match(v, new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm'), name)[1]);
  const cpu = match(v, /^cpu\s+((?:\d+ +){3,}\d+) *$/m, '/proc/stat').at(1)!.trim().split(/ +/).map(Number);
  return { bytes: kib('MemTotal') * 1024, availableBytes: kib('MemAvailable') * 1024, cores: (v.match(/^cpu\d+ /gm) ?? []).length,
    pressure: Number(match(v, /^full avg10=(\d+\.\d+) /m, 'VM memory PSI')[1]), boot: match(v, uuid, 'VM boot_id')[0],
    swapOut: counter(v, 'pswpout'), oom: counter(v, 'oom_kill'), cpu: [cpu.slice(0, 8).reduce((a, b) => a + b, 0), cpu[3]] };
}

function busy(now: number[], then: number[]) {
  const total = now[0] - then[0], idle = now[1] - then[1];
  if (!(total > 0 && idle >= 0 && idle <= total)) throw new Error('CPU-Zähler nicht auswertbar');
  return 100 * (1 - idle / total);
}

type Watch = { check: () => void; close: () => void };
// Der laufende Stream schließt die Lücke zwischen ps-Stichproben (auch kurzlebige Jobs).
export function watch(socketPath: string): Promise<Watch> {
  return new Promise((ok, fail) => {
    let fault = '';
    const lost = (why: string) => { fault ||= why; fail(new Error(fault)); };
    const filters = encodeURIComponent(JSON.stringify({ type: { container: true }, event: { start: true, unpause: true, restart: true } }));
    const req = request({ socketPath, path: `/events?filters=${filters}` }, res => {
      clearTimeout(timer);
      if (res.statusCode !== 200) { lost(`Docker-Events HTTP ${res.statusCode}`); res.destroy(); return; }
      const lines = createInterface({ input: res });
      lines.on('error', () => lost('Docker-Eventstream fehlerhaft'));
      lines.on('line', line => {
        try {
          const event = JSON.parse(line);
          if (event.Type !== 'container' || typeof event.Actor?.Attributes?.name !== 'string') throw new Error('unlesbar');
          if (activeFactory(event.Actor.Attributes)) lost(`Factory-Start während der Messung: ${event.Actor.Attributes.name}`);
        } catch { lost('Docker-Event unlesbar'); }
      });
      res.on('close', () => lost('Docker-Eventstream unterbrochen'));
      res.on('error', () => lost('Docker-Eventstream fehlerhaft'));
      ok({ check: () => { if (fault) throw new Error(fault); }, close: () => req.destroy() });
    });
    const timer = setTimeout(() => { lost('Docker-Eventstream nicht verfügbar'); req.destroy(); }, 6500);
    req.on('error', () => { clearTimeout(timer); lost('Docker-Events nicht erreichbar'); });
    req.end();
  });
}

function options(args: string[]) {
  const keys = ['--socket', '--sha', '--image', '--out'];
  const acceptHostWindow = args.includes('--accept-unquantified-host-reserve');
  const pairs = args.filter(arg => arg !== '--isolated-window' && arg !== '--accept-unquantified-host-reserve');
  if (pairs.length !== 8 || new Set(args).size !== args.length || !args.includes('--isolated-window') ||
      !pairs.every((arg, i) => i % 2 ? !arg.startsWith('--') : keys.includes(arg))) {
    throw new Error('Aufruf: --socket PFAD --sha SHA --image sha256:ID --out NEUER_ORDNER --isolated-window [--accept-unquantified-host-reserve]');
  }
  const opts = Object.fromEntries(keys.map(k => [k, pairs[pairs.indexOf(k) + 1]]));
  if (keys.some(k => !args.includes(k) || !opts[k] || opts[k].startsWith('--')) ||
      !/^[0-9a-f]{40}$/.test(opts['--sha']) || !/^sha256:[a-f0-9]{64}$/.test(opts['--image'])) throw new Error('Vollständige Git-SHA, Image-ID und Pfade erforderlich');
  return { socket: opts['--socket'], sha: opts['--sha'], image: opts['--image'], out: resolve(opts['--out']), acceptHostWindow };
}

type IO = { docker: (args: string[]) => Promise<string>; attach: (id: string) => Promise<string>;
  snapshot: () => Promise<Sample>; check: () => void; pause: (ms: number) => Promise<void> };

type Diagnostics = Awaited<ReturnType<typeof failedDiagnostics>>;
type JobEvidence = { id: string; status: 'bestanden' | 'nicht bestanden' | 'unterbrochen' | 'nicht nachgewiesen'; reason?: string; result?: Job; diagnostics?: Diagnostics };

type Attach = { done: boolean; error?: string; out?: string };

function testRecord(line: string) {
  if (line.length > 1024) return;
  try { return diagnostic(JSON.parse(line)); } catch { /* Unbekannte oder unvollständige Zeile nicht übernehmen. */ }
}

async function failedDiagnostics(io: IO, id: string) {
  const [logs, inspection] = await Promise.allSettled([
    io.docker(['logs', '--tail', String(failureLimit + 4), id]),
    io.docker(['inspect', '--format', '{{json .State}}', id]),
  ]);
  const records = logs.status === 'fulfilled' ? logs.value.split('\n').slice(-(failureLimit + 4)).map(testRecord) : [];
  let container = null;
  if (inspection.status === 'fulfilled') {
    try {
      const { Status, ExitCode, OOMKilled } = JSON.parse(inspection.value);
      if (['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'].includes(Status) &&
          Number.isSafeInteger(ExitCode) && ExitCode >= 0 && ExitCode <= 255 && typeof OOMKilled === 'boolean') {
        container = { state: Status as string, exitCode: Status === 'exited' || Status === 'dead' ? ExitCode as number : null, oomKilled: OOMKilled as boolean };
      }
    } catch { /* Status bleibt unbekannt. */ }
  }
  return { container, logsReadable: logs.status === 'fulfilled',
    failures: records.filter(r => r?.kind === 'test-failure').slice(0, failureLimit), summary: records.findLast(r => r?.kind === 'test-summary') ?? null };
}

async function jobEvidence(io: IO, id: string, a?: Attach): Promise<JobEvidence> {
  if (!a) return { id, status: 'nicht nachgewiesen', reason: 'Attach nicht gestartet' };
  if (!a.done) return { id, status: 'unterbrochen', reason: 'Kein Jobabschluss vor Wellenabbruch beobachtet' };
  if (a.error) return { id, status: 'nicht bestanden', reason: a.error };
  let state;
  try { state = JSON.parse(await io.docker(['inspect', '--format', '{{json .State}}', id])); }
  catch (err) { return { id, status: 'nicht nachgewiesen', reason: `Containerstatus nicht belegbar: ${String(err)}` }; }
  if (state?.Status !== 'exited' || state.OOMKilled !== false || state.ExitCode !== 0) {
    return { id, status: 'nicht bestanden', reason: 'Kein erfolgreicher Containerabschluss' };
  }
  try {
    const out = a.out?.split('\n');
    if (!out || out[0] !== 'bereit' || out.length < 2 || out.length > 3) throw new Error('Fehlender Jobabschluss');
    const summary = out.length === 3 ? testRecord(out[1]) : undefined;
    if (out.length === 3 && (summary?.kind !== 'test-summary' || summary.counts.fail || summary.counts.cancelled || summary.counts.todo || summary.omitted)) {
      throw new Error('Testabschluss unvollständig oder nicht grün');
    }
    let result: Job;
    try { result = { ...JSON.parse(out.at(-1)!), id }; }
    catch { throw new Error('Jobabschluss unlesbar'); }
    checkJob(result);
    return { id, status: 'bestanden', result };
  } catch (err) { return { id, status: 'nicht bestanden', reason: String(err) }; }
}

export async function runWave(io: IO, image: string, token: string, n: number, base: Sample, observe: (s: Sample) => void,
    ids: string[] = [], evidence: JobEvidence[] = []) {
  const attaches = new Map<string, Attach>();
  // Vor dem Cleanup nur belegte Einzelabschlüsse werten. Bei Abbruch zusätzlich
  // die letzte begrenzte Momentaufnahme holen, ohne auf laufende Attaches zu warten.
  const collect = async () => {
    evidence.push(...await Promise.all(ids.map(async id => {
      const attach = attaches.get(id);
      const job = await jobEvidence(io, id, attach);
      if (attach && job.status !== 'bestanden') job.diagnostics = await failedDiagnostics(io, id);
      return job;
    })));
  };
  const read = async (starting: number) => {
    io.check();
    const s = await io.snapshot(); observe(s); io.check(); guard(s, base, starting);
    return s;
  };
  try {
    const initial = await read(n);
    await io.pause(2000);
    const idle = await read(n);
    if (busy(idle.mac.cpu, initial.mac.cpu) > 80 || busy(idle.vm.cpu, initial.vm.cpu) > 80) throw new Error('CPU-Ausgangsreserve unter 20 %');
    for (let i = 0; i < n; i++) {
      io.check();
      const id = await io.docker(containerArgs(image, token, `sf-load-${token}-${i}`, false));
      if (!isId(id) || ids.includes(id)) throw new Error('Ungültige oder doppelte Container-ID');
      ids.push(id);
    }
    const before = await read(n);
    const start = performance.now();
    for (const id of ids) {
      const result: Attach = { done: false };
      attaches.set(id, result);
      void io.attach(id).then(out => { result.done = true; result.out = out; }, err => { result.done = true; result.error = String(err); });
    }
    const check = () => {
      io.check();
      if (performance.now() - start > wallSeconds * 1000) throw new Error('Wellenzeitlimit überschritten');
      for (const [id, a] of attaches) if (a.error) throw new Error(`${id}: ${a.error}`);
    };
    while (true) {
      await read(0); check();
      if ([...attaches.values()].some(a => a.done)) throw new Error('Arbeitscontainer vor Barriere beendet');
      const logs = await Promise.all(ids.map(id => io.docker(['logs', id])));
      if (logs.every(log => log === 'bereit')) break;
      await io.pause(1000);
    }
    check();
    const release = await Promise.allSettled(ids.map(id => io.docker(['exec', id, '/usr/bin/touch', '/tmp/sf-load-release'])));
    if (release.some(r => r.status === 'rejected')) throw new Error('Arbeitsbarriere konnte nicht freigegeben werden');
    while (true) {
      await read(0); check();
      if ([...attaches.values()].every(a => a.done)) break;
      await io.pause(1000);
    }
    await collect();
    const failed = evidence.find(j => j.status !== 'bestanden');
    if (failed) throw new Error(`${failed.id}: ${failed.reason}`);
    const jobs = evidence.map(j => j.result!);
    const after = await read(0);
    const overlapMs = proveWave(jobs, n);
    const seconds = (performance.now() - start) / 1000;
    return { jobs, overlapMs, concurrent: n, seconds, jobsPerMinute: n * 60 / seconds, macBusyPercent: busy(after.mac.cpu, before.mac.cpu), vmBusyPercent: busy(after.vm.cpu, before.vm.cpu) };
  } finally {
    if (evidence.length === 0) await collect();
  }
}

function resolveSocket(path: string) {
  if (process.platform !== 'darwin' || !path.startsWith('/')) throw new Error('Nur macOS mit absolutem Colima-Socketpfad');
  const socket = realpathSync(path);
  if (socket !== realpathSync(join(homedir(), '.colima', 'factory', 'docker.sock')) || !lstatSync(socket).isSocket()) throw new Error('Nicht der lokale Colima-Socket des Profils factory');
  return socket;
}

const runtime = { command, resolveSocket, watch, pause: sleep, readMac: async () => {
  const [pressure, mac] = await Promise.all([command('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']), command('/usr/bin/vm_stat', [])]);
  return parseMac(mac.toString(), pressure.toString().trim(), totalmem(), cpus());
} };

export async function main(args: string[], io = runtime) {
  const opts = options(args);
  const text = async (bin: string, args: string[]) => (await io.command(bin, args)).toString().trim();
  mkdirSync(opts.out, { mode: 0o700 });
  const token = randomUUID();
  const stages: { slots: number; status: string; reason?: string; waves: { samples: Sample[]; ids: string[]; jobs: JobEvidence[]; reason?: string; result?: Awaited<ReturnType<typeof runWave>> }[] }[] =
    [2, 4, 8].map(slots => ({ slots, status: 'nicht nachgewiesen', waves: [] }));
  const report = { schema: 4, ...opts, token, profile: 'factory', startedAt: new Date().toISOString(), limits: { perJob, wallSeconds, pids: 4096 },
    status: 'nicht nachgewiesen', reason: '', stages, context: { macReserveBytes: null } as Record<string, unknown> };
  const save = () => {
    writeFileSync(join(opts.out, 'report.tmp'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    renameSync(join(opts.out, 'report.tmp'), join(opts.out, 'report.json'));
  };
  save();
  let current: typeof stages[number] | undefined;
  let watcher: Watch | undefined;
  let stop = '';
  const interrupt = (signal: string) => { stop ||= signal; };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let client: ReturnType<typeof isolatedDocker> | undefined;
  const docker = (args: string[]) => client!.run(args, args[0] === 'inspect' || args[0] === 'logs' && args[1] === '--tail' ? 1500 : undefined);
  let owns = false;
  const list = async (all: boolean, filters: string[] = []) => {
    const out = await docker(['ps', ...(all ? ['-a'] : []), '--no-trunc', '--format', '{{json .}}', ...filters]);
    return out ? out.split('\n').map(line => {
      const c = JSON.parse(line);
      if (!isId(c.ID) || !['Names', 'Labels', 'State'].every(k => typeof c[k] === 'string')) throw new Error('Docker-Containerliste unlesbar');
      const safeLabels = Object.entries(labelsOf(c.Labels)).filter(([key, value]) =>
        (key === label && value === token) || (['software-factory', 'sf.improve', 'sf.netcheck', 'sf.preview'].includes(key) && value === '1'));
      return { ID: c.ID, Names: c.Names, Labels: safeLabels.map(pair => pair.join('=')).join(','), State: c.State } as Container;
    }) : [];
  };
  const cleanup = async () => {
    if (!owns) return;
    const filter = ['--filter', `label=${label}=${token}`];
    const rows = await list(true, filter);
    for (const c of rows) {
      if (labelsOf(c.Labels)[label] !== token || !new RegExp(`^sf-load-${token}-(?:probe|[0-7])$`).test(c.Names)) throw new Error('Cleanup: Besitz nicht bestätigt');
    }
    if (rows.length) await docker(['rm', '-f', ...rows.map(c => c.ID)]);
    if ((await list(true, filter)).length) throw new Error('Cleanup unvollständig');
    owns = false;
  };
  const check = () => { if (stop) throw new Error(`Abbruch: ${stop}`); watcher?.check(); };
  try {
    const socket = io.resolveSocket(opts.socket);
    client = isolatedDocker(socket, io.command);
    const sha = await text('git', ['rev-parse', 'HEAD']);
    if (sha !== opts.sha || await text('git', ['status', '--porcelain', '--untracked-files=no'])) throw new Error('Sauberer Checkout auf der angegebenen SHA erforderlich');
    const inspected = JSON.parse(await docker(['image', 'inspect', opts.image]));
    if (inspected.length !== 1 || inspected[0].Id !== opts.image || !inspected[0].Config || Object.keys(inspected[0].Config.Volumes ?? {}).length) throw new Error('Lokales Image nicht eindeutig oder deklariert Volumes');
    const archive = await io.command('git', ['archive', '--format=tar', opts.sha, 'runner', 'image', 'scripts', 'workflows', 'playbooks', 'docs', '.factory', 'factory.config.example.json']);
    const vm = () => text('colima', ['ssh', '--profile', 'factory', '--', 'cat', '/proc/sys/kernel/random/boot_id', '/proc/meminfo', '/proc/pressure/memory', '/proc/vmstat', '/proc/stat']);
    const snapshot = async () => {
      const [v, mac, containers] = await Promise.all([vm(), io.readMac(), list(true, ['--filter', 'status=running', '--filter', 'status=paused', '--filter', 'status=restarting'])]);
      return { vm: parseVM(v), mac, containers, at: new Date().toISOString() };
    };
    watcher = await io.watch(socket);
    const base = await snapshot(); report.context.baseline = base; save();
    guard(base, base, 0); check();
    const baselineSamples = [base]; report.context.baselineSamples = baselineSamples;
    let next = base;
    for (let i = 0; i < 5; i++) {
      await io.pause(2000); check();
      const previous = next;
      next = await snapshot(); baselineSamples.push(next); save();
      guard(next, base, 0); check();
      if (busy(next.mac.cpu, previous.mac.cpu) > 80 || busy(next.vm.cpu, previous.vm.cpu) > 80) throw new Error('CPU-Ausgangsreserve unter 20 %');
    }
    report.context.baselineBusyPercent = { mac: busy(next.mac.cpu, base.mac.cpu), vm: busy(next.vm.cpu, base.vm.cpu) };
    guard(next, base, 1);
    requireHostWindow(opts.acceptHostWindow);
    const attach = (id: string, seconds = wallSeconds) => client!.run(['start', '-ai', id], (seconds + 10) * 1000, archive);
    owns = true;
    const probeId = await docker(containerArgs(opts.image, token, `sf-load-${token}-probe`, true));
    if (!isId(probeId)) throw new Error('Probe-ID unlesbar');
    next = await snapshot(); guard(next, base, 1); check();
    const probeSamples = [next]; report.context.probeSamples = probeSamples;
    const attached = attach(probeId, 30).then(out => ({ out }), error => ({ error }));
    let result: Awaited<typeof attached>;
    while (true) {
      const state = await Promise.race([attached, io.pause(1000).then(() => null)]);
      const s = await snapshot(); probeSamples.push(s); save();
      guard(s, base, 0); check();
      if (state) { result = state; break; }
    }
    if ('error' in result) throw result.error;
    const probe = JSON.parse(result.out);
    if (probe.boot !== base.vm.boot || !probe.node || !probe.arch) throw new Error('Docker und SSH messen nicht dieselbe VM oder Probe fehlt');
    if (probe.tmpExec !== true) throw new Error('Ausführung temporärer Testwerkzeuge nicht nachgewiesen');
    report.context.probe = probe;
    await cleanup();
    for (const stage of stages) {
      current = stage;
      for (let i = 0; i < 2; i++) {
        const entry: typeof stage.waves[number] = { samples: [], ids: [], jobs: [] }; stage.waves.push(entry);
        owns = true;
        try {
          entry.result = await runWave({ docker, attach, snapshot, check, pause: io.pause }, opts.image, token, stage.slots, base, s => {
            entry.samples.push(s); save();
          }, entry.ids, entry.jobs);
        } catch (err) {
          entry.reason = String(err);
          save(); // Teilergebnisse vor dem Container-Cleanup sichern.
          throw err;
        }
        await cleanup(); check(); save();
        await io.pause(2000);
      }
      const after = await snapshot(); guard(after, base, 0); check();
      stage.status = 'bestanden'; save();
    }
    report.status = 'bestanden';
  } catch (e) {
    report.reason = String(e);
    report.status = current ? 'nicht bestanden' : 'nicht nachgewiesen';
    if (current) { current.status = report.status; current.reason = report.reason; }
  } finally {
    const closureError = (e: unknown) => {
      report.reason += `${report.reason ? '; ' : ''}Abschluss: ${String(e)}`;
      if (report.status === 'bestanden') report.status = 'nicht bestanden';
    };
    try { await cleanup(); check(); }
    catch (e) { closureError(e); }
    finally {
      try { watcher?.close(); } catch (e) { closureError(e); }
      try { client?.close(); } catch (e) { closureError(e); }
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
    save();
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main(process.argv.slice(2)).then(report => {
    console.log(`${report.status}: ${join(report.out, 'report.json')}`);
    if (report.status !== 'bestanden') { console.error(report.reason); process.exitCode = 1; }
  }).catch(e => { console.error(String(e)); process.exitCode = 1; });
}
