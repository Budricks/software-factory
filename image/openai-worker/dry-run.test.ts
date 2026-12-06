import test from 'node:test';
import assert from 'node:assert/strict';
import { runDryRun } from '../selfhosted/dry-run.ts';

for (const scenario of ['ok', 'test_error', 'timeout', 'test_timeout'] as const) test(`Kostenloser Runpod-Nachbau: ${scenario}`, async () => {
  const { state, cost, calls } = await runDryRun(scenario);
  assert.equal(state.stage, 'stopped');
  assert.equal(state.outcome, scenario === 'test_timeout' ? 'timeout' : scenario);
  assert.equal(state.deadlineMissed, false);
  assert.deepEqual(state.active, []);
  assert.equal(state.cancelRequested, scenario === 'timeout' || scenario === 'test_timeout');
  assert.ok(cost.gpu.simulatedMs! < 4 * 60 * 60_000);
  assert.equal(cost.gpu.actualMs, null);
  assert.equal(cost.storage.realVolumeReadBytes, null);
  assert.equal(cost.costCapGuaranteed, false);
  assert.equal(cost.tokens.total, scenario === 'timeout' ? null : scenario === 'test_timeout' ? 16 : 24);
  assert.equal(calls, scenario === 'timeout' ? 1 : scenario === 'test_timeout' ? 2 : 3);
  if (scenario === 'test_timeout') {
    assert.match(state.detail ?? '', /SIGKILL/);
    assert.match(state.detail ?? '', /Teilstand aus laufendem Test/);
    assert.ok(cost.gpu.simulatedMs! >= (4 * 60 - 5) * 60_000);
  }
  assert.match(state.detail ?? '', scenario === 'test_error' ? /exit_code: 9/ : scenario.endsWith('timeout') ? /Sicherungsfenster/ : /Datei und Test erfolgreich/);
});
