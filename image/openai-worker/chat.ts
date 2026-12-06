// vLLM 0.19.0: nicht-streamende Chat Completions, kein Responses-Zustand auf dem Server.
import { TOOL_DEFINITIONS } from './tools.ts';

export function chatRequest(model: string, instructions: string, input: any[]) {
  const messages: any[] = instructions ? [{ role: 'system', content: instructions }] : [];
  for (const i of input) {
    if (i.role === 'user') messages.push(i);
    else if (i.type === 'chat_assistant') messages.push(i.message);
    else if (i.type === 'function_call_output') messages.push({ role: 'tool', tool_call_id: i.call_id, content: i.output });
  }
  return { model, messages, tools: TOOL_DEFINITIONS.map(({ type, strict: _, ...fn }) => ({ type, function: fn })),
    tool_choice: 'auto', n: 1, stream: false, include_reasoning: false };
}

const token = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

export function chatResponse(raw: any, model: string, key: string) {
  if (raw?.model !== model || !Array.isArray(raw.choices) || raw.choices.length !== 1) return null;
  const choice = raw.choices[0];
  const msg = choice?.message;
  if (choice?.index !== 0 || msg?.role !== 'assistant' || !(msg.content == null || typeof msg.content === 'string')) return null;
  const toolCalls = msg.tool_calls === undefined ? [] : msg.tool_calls;
  if (!Array.isArray(toolCalls)) return null;
  const ids = new Set<string>();
  const calls = [];
  for (const c of toolCalls) {
    if (c?.type !== 'function' || typeof c.id !== 'string' || !/^[\w-]{1,200}$/.test(c.id) || ids.has(c.id) ||
        typeof c.function?.name !== 'string' || !/^[\w-]{1,100}$/.test(c.function.name) || typeof c.function.arguments !== 'string') return null;
    ids.add(c.id);
    calls.push({ type: 'function_call', call_id: c.id, name: c.function.name, arguments: c.function.arguments });
  }
  const reason = choice.finish_reason;
  if (!['stop', 'tool_calls', 'length', 'content_filter'].includes(reason) ||
      (reason === 'tool_calls' && !calls.length) || (reason === 'stop' && (calls.length || !msg.content?.trim()))) return null;
  // Nur explizit benötigte Felder übernehmen, niemals reasoning/reasoning_content (auch wenn der Server sie entgegen der Option sendet).
  const assistant = { role: 'assistant', content: msg.content ?? null,
    ...(calls.length ? { tool_calls: calls.map(c => ({ id: c.call_id, type: 'function', function: { name: c.name, arguments: c.arguments } })) } : {}) };
  // Ein reflektierter Zugang darf weder in Werkzeugargumente noch in die nächste Anfrage gelangen (auch dekodiert).
  const hasKey = (s: string) => s.includes(key);
  const decodedHasKey = (v: unknown): boolean => typeof v === 'string' ? hasKey(v) : !!v && typeof v === 'object' &&
    Object.entries(v).some(([k, value]) => hasKey(k) || decodedHasKey(value));
  if (decodedHasKey(assistant) || calls.some(c => {
    try { return decodedHasKey(JSON.parse(c.arguments)); } catch (e) { return !(e instanceof SyntaxError); }
  })) return null;
  const u = raw.usage;
  return { model, status: reason === 'length' || reason === 'content_filter' ? 'incomplete' : 'completed',
    incomplete_details: { reason }, output_text: msg.content ?? '', output: [{ type: 'chat_assistant', message: assistant }, ...calls],
    usage: { input_tokens: token(u?.prompt_tokens), output_tokens: token(u?.completion_tokens), total_tokens: token(u?.total_tokens),
      input_tokens_details: { cached_tokens: token(u?.prompt_tokens_details?.cached_tokens) },
      output_tokens_details: { reasoning_tokens: token(u?.completion_tokens_details?.reasoning_tokens) } } };
}
