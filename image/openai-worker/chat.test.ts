import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorker } from './worker.ts';
import { MODEL_ALIAS } from '../selfhosted/profile.ts';

const secret = 'nur-im-api-prozess-testwert';
const call = (id: string, name: string, args: string) => ({ id, type: 'function', function: { name, arguments: args } });
const answer = (calls: unknown[] = [], content: string | null = null, finish = calls.length ? 'tool_calls' : 'stop') => ({
  model: MODEL_ALIAS, choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content, tool_calls: calls, reasoning: 'nicht zurücksenden' } }],
  usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
});

async function local(t: test.TestContext, replies: { body?: unknown; status?: number; redirect?: string }[]) {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const reply = replies[requests.length];
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (!reply) { res.writeHead(500).end(); return; }
    if (reply.redirect) res.setHeader('location', reply.redirect);
    res.writeHead(reply.status ?? 200).end(JSON.stringify(reply.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const dir = mkdtempSync(join(tmpdir(), 'sf-chat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const addr = server.address() as { port: number };
  const run = () => runWorker({ protocol: 'vllm', baseUrl: `http://127.0.0.1:${addr.port}`, apiKey: secret,
    model: MODEL_ALIAS, instructions: 'System', prompt: 'Auftrag', workDir: dir,
    logFile: join(dir, 'log'), limits: { maxRetries: 0, requestTimeoutMs: 300 } });
  return { requests, run, dir };
}

test('Chat: JSON-Dateiwerkzeuge, Testbefehl und IDs über mehrere Runden', async t => {
  const { run, requests, dir } = await local(t, [
    { body: answer([call('write-1', 'write_file', '{"path":"a.txt","content":"ok"}'), call('read-1', 'read_file', '{"path":"a.txt"}')]) },
    { body: answer([call('test-1', 'run_command', JSON.stringify({ command: 'test -z "$SELFHOSTED_MODEL_KEY$RUNPOD_API_KEY" && test "$(cat a.txt)" = ok' }))]) },
    { body: answer([], 'Fertig') },
  ]);
  const r = await run();
  assert.equal(r.resultText, 'Fertig');
  assert.equal(r.isError, false);
  assert.equal(r.usage?.totalTokens, 24);
  assert.equal(r.usage?.reasoningTokens, null);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'ok');
  assert.ok(requests.every(r => r.url === '/v1/chat/completions' && r.auth === `Bearer ${secret}`));
  const [first, second, third] = requests.map(r => r.body);
  assert.deepEqual(first.messages.map(m => m.role), ['system', 'user']);
  assert.ok(first.tools[0].function.parameters);
  assert.equal(first.tool_choice, 'auto');
  assert.equal(first.include_reasoning, false);
  assert.equal(first.store, undefined);
  assert.deepEqual(second.messages.slice(3).map(m => m.tool_call_id), ['write-1', 'read-1']);
  assert.match(second.messages[4].content, /^ok$/);
  assert.match(third.messages.at(-1).content, /exit_code: 0/);
  assert.doesNotMatch(JSON.stringify(third), /nicht zurücksenden|nur-im-api-prozess-testwert/);
  assert.doesNotMatch(readFileSync(join(dir, 'log'), 'utf8'), /nicht zurücksenden|nur-im-api-prozess-testwert/);
});

test('Chat: Abschlussbehauptung verdeckt keinen fehlgeschlagenen Pflichtaufruf', async t => {
  const { run, dir, requests } = await local(t, [
    { body: answer([call('teil', 'write_file', '{"path":"teil.txt","content":"ok"}'), call('kaputt', 'write_file', '{')]) },
    { body: answer([], 'Alles erfolgreich') },
  ]);
  const r = await run();
  assert.equal(r.isError, true);
  assert.equal(r.stopReason, 'tool_error');
  assert.match(r.resultText ?? '', /kein gültiges JSON/);
  assert.match(requests[1].body.messages.at(-1).content, /kein gültiges JSON/);
  assert.equal(readFileSync(join(dir, 'teil.txt'), 'utf8'), 'ok');
  assert.match(readFileSync(join(dir, 'log'), 'utf8'), /Alles erfolgreich/);
});

test('Chat: doppelte IDs, falsches Modell und reflektierter Schlüssel lösen keine Werkzeuge aus', async t => {
  const write = call('id', 'write_file', '{"path":"a","content":"x"}');
  for (const body of [answer([write, write]), { ...answer([write]), model: 'anderes-modell' }, answer([call('id', 'write_file', JSON.stringify({ path: 'a', content: secret }))])]) {
    const { run, dir, requests } = await local(t, [{ body }]);
    assert.equal((await run()).stopReason, 'bad_response');
    assert.equal(requests.length, 1);
    assert.throws(() => readFileSync(join(dir, 'a')));
    assert.doesNotMatch(readFileSync(join(dir, 'log'), 'utf8'), new RegExp(secret));
  }
});

test('Chat: HTTP-Fehler werden klassifiziert und Redirects nie verfolgt', async t => {
  for (const [status, kind] of [[401, 'access'], [403, 'access'], [429, 'rate_limit'], [503, 'api'], [307, 'request']] as const) {
    const { run, requests } = await local(t, [{ status, redirect: status === 307 ? '/bezahlt' : undefined, body: { error: { message: secret } } }]);
    const r = await run();
    assert.equal(r.errorKind, kind);
    assert.equal(requests.length, 1);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(secret));
  }
});

test('Chat: Timeout, fehlerhafte Hülle und abgeschnittene Antwort', async t => {
  const hanging = createServer(() => {});
  await new Promise<void>(resolve => hanging.listen(0, '127.0.0.1', resolve));
  t.after(() => { hanging.closeAllConnections(); hanging.close(); });
  const { port } = hanging.address() as { port: number };
  const r = await runWorker({ protocol: 'vllm', baseUrl: `http://127.0.0.1:${port}`, apiKey: secret, model: MODEL_ALIAS,
    instructions: '', prompt: 'x', workDir: '.', limits: { maxRetries: 0, requestTimeoutMs: 50 } });
  assert.equal(r.errorKind, 'timeout');
  assert.equal((await (await local(t, [{ body: { choices: [] } }])).run()).stopReason, 'bad_response');
  assert.equal((await (await local(t, [{ body: answer([], 'abgeschnitten', 'length') }])).run()).stopReason, 'incomplete');
});
