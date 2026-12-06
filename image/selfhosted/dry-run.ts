// Kostenloser Durchstich: genau ein simulierter Pod, ein Loopback-Nachbau ohne externe Abhängigkeiten.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorker } from '../openai-worker/worker.ts';
import { createExecutor } from '../openai-worker/exec.ts';
import { Controller, costReport, SAVE_WINDOW_MS } from './controller.ts';
import { MODEL_ALIAS, MODEL_REVISION, SIMULATION_KEY, simulationEndpoint } from './profile.ts';

export async function runDryRun(scenario: 'ok' | 'test_error' | 'timeout' | 'test_timeout' = 'ok') {
  const root = mkdtempSync(join(tmpdir(), 'sf-runpod-'));
  const disk = join(root, 'disk'), snapshot = join(root, 'volume', MODEL_REVISION);
  const workDir = join(disk, 'repo'), journal = join(disk, 'journal');
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const c = new Controller(journal, now);
  const { podId, deadline } = c.start('trockenlauf');
  const exec = createExecutor();
  let calls = 0;
  const abort = new AbortController();
  const closedRequests: Promise<void>[] = [];
  const toSaveWindow = () => { clock.offset = deadline - SAVE_WINDOW_MS - Date.now(); };
  let watch: ReturnType<typeof setInterval> | undefined;
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST' || req.headers.authorization !== `Bearer ${SIMULATION_KEY}`) {
      res.writeHead(401).end(); return;
    }
    let lease: string;
    try { lease = c.begin(podId, 'request'); }
    catch { res.writeHead(503).end(); return; }
    const closed = new Promise<void>(resolve => res.once('close', resolve));
    closedRequests.push(closed);
    try {
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (body.model !== MODEL_ALIAS || body.tool_choice !== 'auto' || body.stream !== false || !Array.isArray(body.messages)) {
        res.writeHead(400).end(); return;
      }
      ++calls;
      if (scenario === 'timeout') {
        // Keine GPU und keine vier Stunden warten: Uhr ins Sicherungsfenster setzen, realen lokalen Request hängen lassen.
        toSaveWindow();
        await closed;
        return;
      }
      const last = body.messages.at(-1);
      const tool = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      let content = null;
      let toolCalls = [];
      if (calls === 1) toolCalls = [tool('datei-1', 'write_file', { path: 'beispiel.txt', content: 'Nachbau\n' })];
      else if (calls === 2 && last?.role === 'tool' && last.tool_call_id === 'datei-1' && last.content.includes('geschrieben:')) {
        toolCalls = [tool('test-1', 'run_command', { command: scenario === 'test_error' ? 'exit 9' : scenario === 'test_timeout'
          ? 'echo Teilstand aus laufendem Test; touch test-laeuft; exec sleep 60' : 'test "$(cat beispiel.txt)" = Nachbau' })];
      } else if (calls === 3 && last?.role === 'tool' && last.tool_call_id === 'test-1') {
        content = last.content.includes('exit_code: 0') ? 'Datei und Test erfolgreich' : `Test fehlgeschlagen: ${last.content}`;
      } else { res.writeHead(400).end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: MODEL_ALIAS, choices: [{ index: 0, finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
        message: { role: 'assistant', content, tool_calls: toolCalls } }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
    } catch { if (!res.headersSent) res.writeHead(400).end(); }
    finally { await closed; c.end(podId, lease); }
  });
  try {
    mkdirSync(snapshot, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(snapshot, 'config.json'), '{}');
    await c.ready(podId, snapshot, disk, [{ path: 'config.json', size: 2, sha256: createHash('sha256').update('{}').digest('hex') }]);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as { port: number };
    const endpoint = simulationEndpoint({ endpoint: `http://127.0.0.1:${port}` });
    const job = c.begin(podId, 'job');
    let testFailed = false;
    let advanced = false;
    watch = setInterval(() => {
      if (scenario === 'test_timeout' && !advanced && existsSync(join(workDir, 'test-laeuft'))) {
        advanced = true;
        toSaveWindow();
      }
      c.tick(podId, abort);
    }, 25);
    const result = await runWorker({ protocol: 'vllm', baseUrl: endpoint, model: MODEL_ALIAS, apiKey: SIMULATION_KEY, signal: abort.signal,
      instructions: '', prompt: 'Schreibe beispiel.txt und prüfe die Datei.', workDir, toolEnv: {},
      limits: { maxSteps: 4, maxRetries: 0, maxDurationMs: 10_000, requestTimeoutMs: 5_000, toolTimeoutMs: 5_000 },
      exec: async spec => {
        const testLease = c.begin(podId, 'test');
        try {
          const r = await exec(spec);
          testFailed ||= r.exitCode !== 0;
          return r;
        } finally { c.end(podId, testLease); }
      },
    }).finally(() => c.end(podId, job));
    // Ein Client-Timeout alleine beweist keinen abgeschlossenen Server-Request. Erst lokale Verbindungen schließen und Handler abwarten.
    c.drain(podId);
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await Promise.all(closedRequests);
    const restarted = new Controller(journal, now);
    restarted.save(podId, result.errorKind === 'timeout' ? 'timeout' : testFailed ? 'test_error' : result.isError ? 'error' : 'ok',
      result.usageComplete ? result.usage?.totalTokens ?? null : null, result.resultText);
    restarted.stop(podId);
    const state = restarted.confirmStop(podId);
    return { state, cost: costReport(state), calls };
  } finally {
    clearInterval(watch);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}
