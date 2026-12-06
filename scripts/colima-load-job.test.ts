import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entrypoint = fileURLToPath(new URL('./colima-load-job.ts', import.meta.url));

function fixture(t: { after: (cleanup: () => void) => void }, failingLoad?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-job-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Kleine echte TAP-Suite: Die vollständige Suite enthielte diese Regression selbst.
  for (const suite of ['runner', 'image/openai-worker', 'scripts', 'image/openai']) {
    mkdirSync(join(dir, suite), { recursive: true });
    writeFileSync(join(dir, suite, 'fixture.test.ts'), `import test from 'node:test'; test('lokaler Test', () => {});\n`);
  }
  for (const script of ['scripts/load-test.ts', 'runner/scheduler.ts']) {
    copyFileSync(new URL(`../${script}`, import.meta.url), join(dir, script));
  }
  if (failingLoad) writeFileSync(join(dir, 'scripts/load-test.ts'), failingLoad);
  const preload = join(dir, 'preload.mjs');
  writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
if (basename(process.argv[1] ?? '') === 'colima-load-job.ts') {
  const measures = {
    'memory.max': '2684354560', 'memory.swap.max': '0', 'pids.max': '4096',
    'memory.events': 'oom 0\\noom_kill 0\\nmax 0', 'cpu.stat': 'usage_usec 1000',
    'memory.peak': '1000000000', 'pids.peak': '60', 'pids.events': 'max 0',
  };
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...args) => {
    if (path === '/proc/self/cgroup') return '0::/';
    if (typeof path === 'string' && path.startsWith('/sys/fs/cgroup/') && Object.hasOwn(measures, basename(path))) {
      return measures[basename(path)];
    }
    return read(path, ...args);
  };
  syncBuiltinESMExports();
  process.getuid = () => 1001;
}
// Echte synthetische Arbeit mit kleinem Profil, damit der Regressionstest keine zweite Volllast erzeugt.
if (basename(process.argv[1] ?? '') === 'load-test.ts' && !process.argv.includes('--role')) {
  process.argv.push('--workload', 'tiny');
}
`);
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
  delete env.NODE_TEST_CONTEXT;
  return () => spawnSync(process.execPath, ['--experimental-strip-types', entrypoint, 'job'], {
    cwd: dir, env, encoding: 'utf8', timeout: 30_000,
  });
}

test('Echter Job-Entrypoint verarbeitet TAP und Last-JSON trotz Fortschritt auf stderr', t => {
  const run = fixture(t);
  const { status, error, stdout, stderr } = run();
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  const job = JSON.parse(stdout);
  assert.deepEqual(job.tests, { tests: 4, pass: 4, fail: 0, skipped: 0 });
  assert.equal(job.syntheticJobs, 1);
  assert.equal(job.cpuUsec, 1000);
  assert.equal(job.memoryPeak, 1_000_000_000);
  assert.equal(job.oom, 0);
});

test('Fehlgeschlagene echte Kindprozesse liefern getrennte, begrenzte Diagnosen statt Job-JSON', t => {
  const run = fixture(t, `
console.log('ECHTER-TESTFEHLER');
console.error('ALTER-ANFANG-' + 'x'.repeat(40_000) + '-LETZTE-DIAGNOSE');
process.exitCode = 7;
`);
  const { status, error, stdout, stderr } = run();
  assert.ifError(error);
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /stdout:\n[\s\S]*ECHTER-TESTFEHLER[\s\S]*stderr:\n[\s\S]*LETZTE-DIAGNOSE/);
  assert.doesNotMatch(stderr, /ALTER-ANFANG/);
  assert.ok(stderr.length < 11_000, 'Diagnose muss begrenzt bleiben');
});
