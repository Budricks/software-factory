// Deterministischer Chat-Nachbau für den normalen Job-Einstieg. Kein Agent, kein Cloud-Client.
import { createServer } from 'node:http';
import { MODEL_ALIAS, loopbackOrigin } from './profile.ts';

const phaseHeadings: Record<string, RegExp> = {
  check: /^## Anweisung für diesen Lauf: Prüfung \(/m,
  build: /^## Anweisung für diesen Lauf: Bau /m,
  accept: /^## Anweisung für diesen Lauf: Abnahme \(/m,
};

export async function startJobApi(origin: string, key: string, phase: string, command: string) {
  const port = Number(new URL(loopbackOrigin(origin)).port || 80);
  const heading = Object.hasOwn(phaseHeadings, phase) ? phaseHeadings[phase] : null;
  if (!heading) throw new Error('Unbekannte Simulationsphase.');
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401).end(); return; }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2_000_000) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(raw);
      const messages = body?.messages;
      if (body?.model !== MODEL_ALIAS || body.stream !== false || body.tool_choice !== 'auto' || raw.includes(key) ||
          !Array.isArray(messages) || messages[1]?.role !== 'user' || typeof messages[1].content !== 'string' ||
          !heading.test(messages[1].content)) { res.writeHead(400).end(); return; }
      const last = messages.at(-1);
      const tool = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      let content: string | null = null;
      let calls = [];
      if (messages.length === 2) calls = [tool('repo', 'list_files', { path: '.' })];
      else if (last?.role === 'tool' && last.tool_call_id === 'repo') calls = [tool('probe', 'run_command', { command })];
      else if (last?.role === 'tool' && last.tool_call_id === 'probe') content = `Simulation ${phase}: lokaler Chat-Werkzeuglauf beendet; keine Phasenfreigabe.`;
      else { res.writeHead(400).end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: MODEL_ALIAS, choices: [{ index: 0, finish_reason: calls.length ? 'tool_calls' : 'stop',
        message: { role: 'assistant', content, tool_calls: calls } }] }));
    } catch { if (!res.headersSent) res.writeHead(400).end(); }
  });
  // Erst nach erfolgreichem exklusiven Bind den Worker aufrufen. Bei Portkonflikt niemals an einen fremden Listener senden.
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen({ host: '127.0.0.1', port, exclusive: true }, resolve));
  return () => new Promise<void>((resolve, reject) => {
    server.close(e => e ? reject(e) : resolve());
    server.closeAllConnections();
  });
}
