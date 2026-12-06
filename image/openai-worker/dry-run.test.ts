import test from 'node:test';
import assert from 'node:assert/strict';
import { runDryRun } from '../selfhosted/dry-run.ts';

for (const scenario of ['ok', 'test_error', 'timeout'] as const) test(`Kostenloser Runpod-Nachbau: ${scenario}`, async () => {
  const { state, cost, calls } = await runDryRun(scenario);
  assert.equal(state.stage, 'stopped');
  assert.equal(state.outcome, scenario);
  assert.equal(state.deadlineMissed, false);
  assert.deepEqual(state.active, []);
  assert.equal(state.cancelRequested, scenario === 'timeout');
  assert.ok(cost.gpu.simulatedMs! < 4 * 60 * 60_000);
  assert.equal(cost.gpu.actualMs, null);
  assert.equal(cost.storage.realVolumeReadBytes, null);
  assert.equal(cost.costCapGuaranteed, false);
  assert.equal(cost.tokens.total, scenario === 'timeout' ? null : 24);
  assert.equal(calls, scenario === 'timeout' ? 1 : 3);
  assert.match(state.detail ?? '', scenario === 'test_error' ? /exit_code: 9/ : scenario === 'timeout' ? /Zeitüberschreitung/ : /Datei und Test erfolgreich/);
});
