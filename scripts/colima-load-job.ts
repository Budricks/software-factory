// Läuft ausschließlich im kurzlebigen, netzlosen Lastcontainer. Kein Factory-Entrypoint.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { diagnostic, failureLimit } from './colima-test-reporter.ts';

export function counter(text: string, key: string) {
  const match = new RegExp(`^${key}\\s+(\\d+)\\s*$`, 'm').exec(text);
  const n = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(n)) throw new Error(`Messwert fehlt: ${key}`);
  return n;
}

const cg = (name: string) => readFileSync(`/sys/fs/cgroup/${name}`, 'utf8').trim();
function scalar(name: string) { return counter(`value ${cg(name)}`, 'value'); }
function meters() {
  if (readFileSync('/proc/self/cgroup', 'utf8').trim() !== '0::/') throw new Error('Privater cgroup-v2-Namensraum fehlt');
  if (scalar('memory.max') !== 2560 * 2 ** 20 || scalar('memory.swap.max') !== 0 || scalar('pids.max') !== 4096) {
    throw new Error('Containergrenzen fehlen');
  }
  const memory = cg('memory.events');
  return { cpuUsec: counter(cg('cpu.stat'), 'usage_usec'), memoryPeak: scalar('memory.peak'), pidsPeak: scalar('pids.peak'),
    oom: counter(memory, 'oom') + counter(memory, 'oom_kill'), memoryHits: counter(memory, 'max'), pidsHits: counter(cg('pids.events'), 'max') };
}

type Diagnostic = NonNullable<ReturnType<typeof diagnostic>>;

function node(args: string[], onTestRecord?: (record: Diagnostic) => void) {
  return new Promise<{ stdout: string; exit: number | string }>((ok, fail) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    // Rohdaten aus Fehlermeldungen (auch Assertion-Werte) werden nicht veröffentlicht.
    child.stderr.resume();
    if (onTestRecord) {
      createInterface({ input: child.stdout }).on('line', line => {
        if (line.length > 1024) return;
        try {
          const record = diagnostic(JSON.parse(line));
          if (record) onTestRecord(record);
        } catch { /* Nur vollständige, validierte Reporter-Zeilen weitergeben. */ }
      });
    } else child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout = (stdout + text).slice(-32_768); });
    child.on('error', () => fail(new Error('Node-Kindprozess konnte nicht gestartet werden')));
    child.on('close', (code, signal) => ok({ stdout, exit: code ?? signal ?? 'unbekannt' }));
  });
}

function checkTempExec() {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'sf-load-exec-'));
    const file = join(dir, 'check');
    writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    // Nicht per `sh <Datei>`: Das würde auch auf einem noexec-Mount funktionieren.
    if (spawnSync(file, [], { stdio: 'ignore', timeout: 2000 }).status !== 0) throw new Error();
  } catch {
    throw new Error('Temporäre Testwerkzeuge nicht ausführbar: /tmp muss schreibbar und mit exec gemountet sein');
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

async function job() {
  meters();
  if (process.getuid?.() !== 1001 || Number(process.versions.node.split('.')[0]) < 23) throw new Error('Job-UID oder Node-Version ungeeignet');
  if (process.argv[2] === 'probe') {
    checkTempExec();
    console.log(JSON.stringify({ boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), node: process.version, arch: process.arch, tmpExec: true }));
    return;
  }
  const start = Date.now();
  let summary: Extract<Diagnostic, { kind: 'test-summary' }> | undefined;
  let failureCount = 0;
  const [tests, load] = await Promise.all([
    node(['--test', `--test-reporter=${resolve(import.meta.dirname, 'colima-test-reporter.ts')}`,
      'runner/', 'image/openai-worker/', 'scripts/*.test.ts', 'image/openai/'], record => {
      if (record.kind === 'test-summary') {
        if (!summary) console.log(JSON.stringify(record));
        summary = record;
      } else if (failureCount++ < failureLimit) console.log(JSON.stringify(record));
    }).then(result => {
      const { tests, pass, fail, skipped, cancelled, todo } = summary?.counts ?? {};
      if (result.exit !== 0 || failureCount || !pass || fail !== 0 || pass + skipped! !== tests || cancelled !== 0 || todo !== 0) {
        throw new Error(`Repo-Tests nicht bestanden (Node-Status ${result.exit})`);
      }
      return { tests, pass, fail, skipped };
    }),
    node(['scripts/load-test.ts', '--levels', '1', '--jobs-per-slot', '1']),
  ]);
  if (load.exit !== 0) throw new Error(`Synthetische Last nicht bestanden (Node-Status ${load.exit})`);
  let level;
  try { level = JSON.parse(load.stdout).levels?.[0]; }
  catch { throw new Error('Synthetischer Lastbericht unlesbar'); }
  if (level?.jobs?.completed !== 1 || level.jobs.failed !== 0 || level.jobs.oomKills !== 0 || level.jobs.failedSubAgents !== 0) {
    throw new Error('Synthetische Last nicht nachgewiesen');
  }
  console.log(JSON.stringify({ start, end: Date.now(), tests, syntheticJobs: level.jobs.completed, ...meters() }));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  job().catch(e => {
    console.error(String(e));
    // Der Docker-Logtreiber soll auch bei sofortigem Wellenabbruch alle Diagnosezeilen sehen.
    process.stdout.write('', () => process.exit(1));
  });
}
