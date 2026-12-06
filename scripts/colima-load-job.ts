// Läuft ausschließlich im kurzlebigen, netzlosen Lastcontainer. Kein Factory-Entrypoint.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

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

function node(args: string[]) {
  return new Promise<string>((ok, fail) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    // TAP und JSON stehen auf stdout; Fortschritt auf stderr ist kein Teil des Protokolls.
    child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout = (stdout + text).slice(-32_768); });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-5000); });
    child.on('error', fail);
    child.on('close', (code, signal) => code === 0 ? ok(stdout) :
      fail(new Error(`Node: ${code ?? signal}\nstdout:\n${stdout.slice(-5000)}\nstderr:\n${stderr}`)));
  });
}

export function tapSummary(tap: string) {
  const last = (key: string) => {
    const m = [...tap.matchAll(new RegExp(`^# ${key} (\\d+)$`, 'gm'))].at(-1);
    if (!m) throw new Error(`TAP-Abschluss fehlt: ${key}`);
    return Number(m[1]);
  };
  const result = { tests: last('tests'), pass: last('pass'), fail: last('fail'), skipped: last('skipped') };
  if (result.pass <= 0 || result.fail !== 0 || result.pass + result.skipped !== result.tests || last('cancelled') !== 0 || last('todo') !== 0) {
    throw new Error('TAP-Abschluss unvollständig oder nicht grün');
  }
  return result;
}

async function job() {
  meters();
  if (process.getuid?.() !== 1001 || Number(process.versions.node.split('.')[0]) < 23) throw new Error('Job-UID oder Node-Version ungeeignet');
  if (process.argv[2] === 'probe') {
    console.log(JSON.stringify({ boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), node: process.version, arch: process.arch }));
    return;
  }
  const start = Date.now();
  const [tap, load] = await Promise.all([
    node(['--test', '--test-reporter=tap', 'runner/', 'image/openai-worker/', 'scripts/*.test.ts', 'image/openai/']),
    node(['scripts/load-test.ts', '--levels', '1', '--jobs-per-slot', '1']),
  ]);
  const level = JSON.parse(load).levels?.[0];
  if (level?.jobs?.completed !== 1 || level.jobs.failed !== 0 || level.jobs.oomKills !== 0 || level.jobs.failedSubAgents !== 0) {
    throw new Error(`Synthetische Last nicht nachgewiesen: ${JSON.stringify(level?.jobs)}`);
  }
  console.log(JSON.stringify({ start, end: Date.now(), tests: tapSummary(tap), syntheticJobs: level.jobs.completed, ...meters() }));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  job().catch(e => { console.error(String(e)); process.exit(1); });
}
