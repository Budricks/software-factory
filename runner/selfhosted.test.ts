import test from 'node:test';
import assert from 'node:assert/strict';
import { decideSelection, confirmationBody, parseConfirmation, PROVIDER_MARK } from './selection.ts';
import { getProvider } from './provider.ts';
import { dockerRunArgs, type Config } from './main.ts';
import { MODEL_ALIAS } from '../image/selfhosted/profile.ts';

const endpoint = 'http://127.0.0.1:8111';
const cfg = { model: 'opus', workflow: 'pocock', containerMemory: '4g', selfhosted: { endpoint } } as Config;
const explicit = { author: { login: 'thomas' }, body: `factory-provider: selfhosted\nfactory-model: ${MODEL_ALIAS}`, comments: [] };
const context = { cfg, status: 'new', state: {}, trusted: () => true, isFactory: () => false,
  env: { CLAUDE_CODE_OAUTH_TOKEN: 'not-used', OPENAI_API_KEY: 'not-used', RUNPOD_API_KEY: 'not-used', SELFHOSTED_MODEL_KEY: 'not-used' } };
const expected = { provider: 'selfhosted', model: MODEL_ALIAS, endpoint } as const;

test('Selfhosting ausdrücklich auswählen und Modell und Endpoint über Phasen festhalten', () => {
  assert.deepEqual(decideSelection(context, explicit), { kind: 'run', sel: expected, confirm: true });
  assert.deepEqual(parseConfirmation(`${PROVIDER_MARK}\n${confirmationBody(expected)}`), expected);
  const pinned = { ...context, state: { selection: expected }, status: 'approved' };
  assert.deepEqual(decideSelection(pinned, { ...explicit, body: 'factory-provider: openai' }), { kind: 'run', sel: expected, confirm: true });
  assert.equal(decideSelection({ ...pinned, cfg: { ...cfg, selfhosted: { endpoint: 'http://127.0.0.1:8112' } } }, explicit).kind, 'error');
  assert.equal(decideSelection(context, { ...explicit, body: 'factory-provider: selfhosted' }).kind, 'error');
  assert.deepEqual(decideSelection(context, { ...explicit, body: '' }), { kind: 'run', sel: { provider: 'claude', model: 'opus' }, confirm: false });
});

test('Echtstart immer gesperrt; auch vollständige oder inkonsistente Cloud-Konfiguration ist kein Opt-in', () => {
  for (const profile of [undefined, {}, { endpoint: 'https://api.openai.com' }, { endpoint: 'http://localhost:8111' },
    { endpoint: `${endpoint}/v1` }, { endpoint, liveApproved: true }, { endpoint, cloudId: 'pod' },
    { endpoint, mode: 'live', cloudId: 'pod', volumeId: 'volume', endpointId: 'endpoint', liveApproved: true }]) {
    assert.equal(decideSelection({ ...context, cfg: { ...cfg, selfhosted: profile as Config['selfhosted'] } }, explicit).kind, 'error');
    assert.throws(() => getProvider('selfhosted').containerEnv({ ...cfg, selfhosted: profile as Config['selfhosted'] }, expected));
  }
});

test('Container bekommt nur erlaubte Origin und keinen Anbieter- oder Controllerzugang', () => {
  const { args, processEnv } = dockerRunArgs(cfg, { name: 'test', repo: 'a/b', issue: 1, phase: 'accept', mode: 'new', dir: '/job', scen: '/scen', image: 'test' }, expected, context.env);
  assert.ok(args.includes(`SELFHOSTED_ENDPOINT=${endpoint}`));
  assert.ok(args.includes(`MODEL=${MODEL_ALIAS}`));
  assert.ok(args.includes('sf.provider=selfhosted'));
  assert.ok(args.includes('PROVIDER=selfhosted'));
  assert.ok(args.includes('/scen:/scenarios:ro'));
  assert.deepEqual(processEnv, {});
  assert.doesNotMatch(args.join(' '), /KEY|TOKEN(?!.*scenarios)|not-used/); // GH_TOKEN bleibt für Factory-Operationen erlaubt
});
