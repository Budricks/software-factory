// Deterministischer lokaler Nachbau der OpenAI Responses API (nur für Tests).
// Lauscht ausschließlich auf 127.0.0.1, beantwortet `POST /v1/responses` der Reihe nach aus einem Skript,
// zeichnet jede Anfrage auf (Body + Header) und zählt Aufrufe. Wiederverwendbar für #8 (Fehlerfälle) und #11.
//
//   const api = await startFakeApi([
//     respond([functionCall("read_file", { path: "a.txt" }, "call_1")]),
//     respond([message("fertig")], { usage: usage(10, 5) }),
//   ]);
//   await runWorker({ baseUrl: api.baseUrl, ... });
//   api.calls            // 2
//   api.requests[1].body // zweite Anfrage (JSON)
//   await api.close();
//
// Ein Skriptschritt ist entweder ein Antwortobjekt (wird als 200 JSON geliefert), ein `FakeReply`
// ({ status, body, headers, delayMs, raw }) oder eine Funktion, die aus der Anfrage einen der beiden baut.
// Ist das Skript erschöpft, antwortet der Nachbau mit 500 und `error.code = "fake_script_exhausted"`.

import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeRequest = { method: string; path: string; headers: IncomingHttpHeaders; body: any; rawBody: string };
export type FakeReply = {
  status?: number;
  body?: unknown;              // wird als JSON serialisiert
  raw?: string;                // stattdessen roh senden (z. B. beschädigtes JSON)
  headers?: Record<string, string>;
  delayMs?: number;            // Antwort verzögern (Zeitgrenzen testen)
  destroy?: boolean;           // Verbindung ohne Antwort schließen (abgebrochene Antwort)
  partial?: boolean;           // Kopf + halben Körper senden, dann Verbindung schließen (mitten im Körper abgebrochen)
};
export type ScriptStep = Record<string, unknown> | FakeReply | ((req: FakeRequest) => Record<string, unknown> | FakeReply);

export type FakeApi = {
  baseUrl: string;
  readonly calls: number;
  requests: FakeRequest[];
  close(): Promise<void>;
};

const isReply = (x: any): x is FakeReply =>
  x && typeof x === "object" && !("output" in x) && ("status" in x || "body" in x || "raw" in x || "delayMs" in x || "destroy" in x || "partial" in x);

export async function startFakeApi(script: ScriptStep[], expectedPath = "/v1/responses"): Promise<FakeApi> {
  const requests: FakeRequest[] = [];
  let next = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: any = null;
      try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }
      const fr: FakeRequest = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body, rawBody };
      requests.push(fr);
      let reply: FakeReply;
      if (fr.method !== "POST" || fr.path !== expectedPath) {
        reply = { status: 404, body: { error: { message: `Nachbau kennt ${fr.method} ${fr.path} nicht`, code: "not_found" } } };
      } else if (next >= script.length) {
        reply = { status: 500, body: { error: { message: "Skript des Nachbaus erschöpft", code: "fake_script_exhausted" } } };
      } else {
        const step = script[next++];
        const produced = typeof step === "function" ? step(fr) : step;
        reply = isReply(produced) ? produced : { status: 200, body: produced };
      }
      if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
      if (reply.destroy) { req.socket.destroy(); return; }
      if (res.destroyed) return;
      const payload = reply.raw ?? JSON.stringify(reply.body ?? {});
      if (reply.partial) {
        res.writeHead(reply.status ?? 200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)), ...(reply.headers ?? {}) });
        res.write(payload.slice(0, Math.floor(payload.length / 2)), () => req.socket.destroy());
        return;
      }
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.headers ?? {}) });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get calls() { return requests.length; },
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

// ---------- Bausteine für Antworten (Feldnamen wie in der Responses API) ----------

let seq = 0;
const id = (p: string) => `${p}_fake_${++seq}`;

export function functionCall(name: string, args: unknown, callId: string = id("call")) {
  return {
    type: "function_call", id: id("fc"), call_id: callId, name,
    arguments: typeof args === "string" ? args : JSON.stringify(args), status: "completed",
  };
}

export function message(text: string) {
  return {
    type: "message", id: id("msg"), role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

export function usage(input: number, output: number, extra: { cached?: number; reasoning?: number } = {}) {
  return {
    input_tokens: input, input_tokens_details: { cached_tokens: extra.cached ?? 0 },
    output_tokens: output, output_tokens_details: { reasoning_tokens: extra.reasoning ?? 0 },
    total_tokens: input + output,
  };
}

/** Vollständiges Response-Objekt. `opts.usage: null` lässt das Feld weg (unbekannter Verbrauch). */
export function respond(output: unknown[], opts: { usage?: ReturnType<typeof usage> | null; model?: string; status?: string; incomplete_details?: unknown } = {}) {
  const r: Record<string, unknown> = {
    id: id("resp"), object: "response", status: opts.status ?? "completed",
    model: opts.model ?? "gpt-fake-2026-01-01", output,
    incomplete_details: opts.incomplete_details ?? null, error: null,
  };
  if (opts.usage !== null) r.usage = opts.usage ?? usage(100, 20);
  return r;
}

/**
 * Fehlerantwort im Format der API: `{ error: { message, type, param, code } }` (siehe docs/providers.md, Abschnitt Fehler).
 * `headers` z. B. `{ "retry-after": "7" }`.
 */
export function apiError(status: number, msg: string, e: { code?: string; type?: string; param?: string } = {},
  headers?: Record<string, string>): FakeReply {
  return {
    status, headers,
    body: { error: { message: msg, type: e.type ?? null, param: e.param ?? null, code: e.code ?? null } },
  };
}
