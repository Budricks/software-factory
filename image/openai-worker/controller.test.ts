import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Controller, MAX_RUNTIME_MS, SAVE_WINDOW_MS, costReport } from '../selfhosted/controller.ts';
import { MODEL_REVISION } from '../selfhosted/profile.ts';
import { servingPlan } from '../selfhosted/snapshot.ts';

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'runpod-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const snapshot = join(root, 'volume', MODEL_REVISION), local = join(root, 'disk'), journal = join(local, 'journal');
  mkdirSync(snapshot, { recursive: true });
  mkdirSync(local);
  writeFileSync(join(snapshot, 'config.json'), '{}');
  const manifest = [{ path: 'config.json', size: 2, sha256: createHash('sha256').update('{}').digest('hex') }];
  let time = 100;
  const controller = () => new Controller(journal, () => time);
  const setTime = (now: number) => { time = now; };
  const ready = (c: Controller, pod: string) => c.ready(pod, snapshot, local, manifest);
  return { controller, setTime, snapshot, local, manifest, journal, ready };
}

test('Leere Queue reicht nicht: Jobs, Requests und Tests enden vor Sicherung und bestätigtem Stop', async t => {
  const { controller, ready, setTime } = fixture(t);
  const c = controller();
  const { podId } = c.start('job-26');
  assert.equal(c.start('job-26').podId, podId);
  assert.throws(() => c.start('anderer-job'), /bereits/);
  assert.throws(() => c.stop('fremder-pod'), /fremd/i);
  assert.throws(() => c.deleteVolume(), /verboten/);
  await ready(c, podId);
  const job = c.begin(podId, 'job');
  const req = c.begin(podId, 'request');
  const testRun = c.begin(podId, 'test');
  c.drain(podId);
  assert.throws(() => c.begin(podId, 'job'), /keine neue/);
  c.end(podId, job);
  assert.throws(() => c.save(podId, 'test_error'), /aktiv/);
  c.end(podId, req);
  assert.throws(() => c.save(podId, 'test_error'), /aktiv/);
  const restarted = controller();
  restarted.end(podId, testRun);
  assert.throws(() => restarted.stop(podId), /Sicherung/);
  restarted.save(podId, 'test_error', null, 'Test fehlgeschlagen');
  setTime(5_100);
  assert.equal(restarted.stop(podId).stage, 'stopping');
  assert.equal(costReport(restarted.state()!).gpu.simulatedMs, null);
  assert.equal(restarted.confirmStop(podId).stage, 'stopped');
  assert.deepEqual(c.stop(podId), restarted.confirmStop(podId));
  assert.equal(c.start('job-26').stopConfirmedAt, 5_100);
  const cost = costReport(c.state()!);
  assert.equal(cost.gpu.simulatedMs, 5_000);
  assert.equal(cost.gpu.usd, null);
  assert.equal(cost.storage.snapshotBytesRead, 2);
  assert.equal(cost.tokens.total, null);
});

test('Vier Stunden ab Start inklusive Bereitschaft; Deadline löscht niemals Aktivität', async t => {
  const { controller, ready, setTime } = fixture(t);
  const c = controller();
  const { podId, deadline } = c.start('frist');
  assert.equal(deadline, 100 + MAX_RUNTIME_MS);
  setTime(200);
  await ready(c, podId);
  const req = c.begin(podId, 'request');
  setTime(deadline - SAVE_WINDOW_MS);
  assert.equal(c.tick(podId).cancelRequested, true);
  assert.equal(c.state()?.stage, 'draining');
  setTime(deadline);
  assert.equal(c.tick(podId).deadlineMissed, true);
  assert.throws(() => c.save(podId, 'timeout'), /aktiv/);
  c.end(podId, req);
  assert.equal(c.save(podId, 'timeout').outcome, 'timeout');
  c.stop(podId);
  assert.equal(c.confirmStop(podId).deadlineMissed, true);
});

test('Hängender Start gibt im Sicherungsfenster Timeout-Sicherung und Stop frei', t => {
  const { controller, setTime } = fixture(t);
  const c = controller();
  const { podId, deadline } = c.start('start-hängt');
  setTime(deadline - SAVE_WINDOW_MS);
  c.tick(podId);
  c.save(podId, 'timeout');
  c.stop(podId);
  assert.equal(c.confirmStop(podId).deadlineMissed, false);
});

test('Parallele Prozesse einigen sich auf eine Pod-ID, Neustart behält sie', async t => {
  const { controller, journal } = fixture(t);
  const file = new URL('../selfhosted/controller.ts', import.meta.url).href;
  const script = `import { Controller } from ${JSON.stringify(file)}; console.log(new Controller(process.argv[1]).start('run').podId)`;
  const exec = promisify(execFile);
  const results = await Promise.all(Array.from({ length: 5 }, () => exec(process.execPath, ['--input-type=module', '-e', script, journal])));
  assert.equal(new Set(results.map(x => x.stdout.trim())).size, 1);
  assert.equal(controller().state()?.podId, results[0].stdout.trim());
});

test('Fehlender, manipulierter und verlinkter Snapshot sperrt Serving; Caches bleiben lokal', async t => {
  const { snapshot, local, manifest } = fixture(t);
  const plan = await servingPlan(snapshot, local, manifest);
  assert.equal(plan.args[0], snapshot);
  for (const dir of Object.values(plan.env).filter(x => x.startsWith('/'))) assert.ok(dir.startsWith(`${local}/`));
  await assert.rejects(servingPlan(snapshot, snapshot, manifest), /getrennt/);
  writeFileSync(join(snapshot, 'config.json'), '[]');
  await assert.rejects(servingPlan(snapshot, local, manifest), /Prüfsumme/);
  rmSync(join(snapshot, 'config.json'));
  await assert.rejects(servingPlan(snapshot, local, manifest), /Snapshot/);
  writeFileSync(join(local, 'config.json'), '{}');
  symlinkSync(join(local, 'config.json'), join(snapshot, 'config.json'));
  await assert.rejects(servingPlan(snapshot, local, manifest), /Snapshot/);
});
