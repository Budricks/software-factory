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
  return Object.assign((mode = 'job', temp = dir) => spawnSync(process.execPath, ['--experimental-strip-types', entrypoint, mode], {
    cwd: dir, env: { ...env, TMPDIR: temp }, encoding: 'utf8', timeout: 30_000,
  }), { dir });
}

test('Probe führt eine echte ausführbare temporäre Datei aus und scheitert geschlossen ohne brauchbaren Arbeitsbereich', t => {
  const run = fixture(t);
  const ready = run('probe');
  assert.ifError(ready.error);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(JSON.parse(ready.stdout).tmpExec, true);

  const blocked = run('probe', join(run.dir, 'preload.mjs'));
  assert.ifError(blocked.error);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /Temporäre Testwerkzeuge nicht ausführbar/);
});

test('Echter Job-Entrypoint verarbeitet TAP und Last-JSON trotz Fortschritt auf stderr', t => {
  const run = fixture(t);
  const { status, error, stdout, stderr } = run();
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  const [suite, job] = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(suite.kind, 'test-summary');
  assert.deepEqual(job.tests, { tests: 4, pass: 4, fail: 0, skipped: 0 });
  assert.equal(job.syntheticJobs, 1);
  assert.equal(job.cpuUsec, 1000);
  assert.equal(job.memoryPeak, 1_000_000_000);
  assert.equal(job.oom, 0);
});

test('Echte Testfehler bleiben trotz vieler grüner Fälle als begrenzte, bereinigte Diagnosen erhalten', t => {
  const run = fixture(t, 'console.log(JSON.stringify({levels:[{jobs:{completed:1,failed:0,oomKills:0,failedSubAgents:0}}]}));');
  writeFileSync(join(run.dir, 'runner/fixture.test.ts'), `import test from 'node:test';
import assert from 'node:assert/strict';
test('GEHEIMER TITEL', () => assert.equal('GEHEIMER ISTWERT', 'erwartet'));
test('anderer Fehler', () => { throw Object.assign(new Error('GEHEIME NACHRICHT'), { code: 'EROFS' }); });
for (let i = 0; i < 7; i++) test('weiterer roter Test ' + i, () => assert.fail('GEHEIME DETAILS'));
for (let i = 0; i < 843; i++) test('späterer grüner Test ' + i, () => {});
`);
  const { status, error, stdout, stderr } = run();
  assert.ifError(error);
  assert.equal(status, 1);
  const records = stdout.trim().split('\n').map(line => JSON.parse(line));
  const failures = records.filter(r => r.kind === 'test-failure');
  assert.equal(failures.length, 9);
  assert.deepEqual(failures.slice(0, 2).map(r => [r.file, r.line, r.code]), [
    ['runner/fixture.test.ts', 3, 'ERR_ASSERTION'], ['runner/fixture.test.ts', 4, 'EROFS'],
  ]);
  assert.deepEqual(records.at(-1).counts, { tests: 855, pass: 846, fail: 9, skipped: 0, cancelled: 0, todo: 0 });
  assert.doesNotMatch(stdout + stderr, /GEHEIM/);
  assert.ok(stdout.length + stderr.length < 5000);
});

test('Fehlgeschlagene echte Kindprozesse liefern einen sicheren Status statt Job-JSON oder Rohausgabe', t => {
  const run = fixture(t, `
console.log('ECHTER-TESTFEHLER');
console.error('ALTER-ANFANG-' + 'x'.repeat(40_000) + '-LETZTE-DIAGNOSE');
process.exitCode = 7;
`);
  const { status, error, stdout, stderr } = run();
  assert.ifError(error);
  assert.equal(status, 1);
  assert.equal(JSON.parse(stdout).kind, 'test-summary');
  assert.match(stderr, /Synthetische Last nicht bestanden .*7/);
  assert.doesNotMatch(stderr, /ALTER-ANFANG|ECHTER-TESTFEHLER|LETZTE-DIAGNOSE/);
  assert.ok(stderr.length < 11_000, 'Diagnose muss begrenzt bleiben');
});
