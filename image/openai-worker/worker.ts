// OpenAI-Arbeiter: mehrstufige Werkzeugschleife über die Responses API (`POST {baseUrl}/v1/responses`, nur fetch).
//
// Gesprächszustand: Wir führen die Eingabeliste selbst fort (alle `output`-Elemente einer Antwort + unsere
// `function_call_output`s werden an `input` angehängt) und senden `store: false`. Begründung: kein serverseitig
// gespeicherter Verlauf (Datenhaltung bei OpenAI minimal), jede Anfrage ist in sich vollständig und im Nachbau
// prüfbar, und es gibt keine Abhängigkeit von `previous_response_id`-Lebensdauern bei Wiederaufnahmen.
// Damit Reasoning-Modelle ihre Denkschritte über `store: false` hinweg behalten, fordern wir
// `include: ["reasoning.encrypted_content"]` an und reichen die Reasoning-Elemente unverändert zurück.
// Beleg (abgerufen 2026-12-06, https://developers.openai.com/api/reference/resources/responses/methods/create):
// `store` „optional boolean or null (default: true)“; `include`-Wert `reasoning.encrypted_content` „enables reasoning
// items to be used in multi-turn conversations when using the Responses API statelessly (like when the `store`
// parameter is set to `false`, or when an organization is enrolled in the zero data retention program)“.
//
// Grenzen (jede mit benannter Abbruchursache `stopReason`): maxSteps → "max_steps", maxDurationMs → "timeout",
// maxTotalTokens → "token_budget". Zeit pro Werkzeug (toolTimeoutMs) und Ausgabelänge pro Werkzeugergebnis
// (maxToolOutputChars) beenden den Lauf nicht, sondern werden dem Modell im Werkzeugergebnis gemeldet.
//
// API-Fehler (#8, Klassen und Belege in errors.ts): Nicht wiederholt werden 401/403 (access), unbekanntes Modell (model),
// erschöpftes Guthaben/Kontingent (budget → der Runner pausiert den Auftrag) und ungültige Anfragen (request).
// Begrenzt wiederholt (höchstens maxRetries pro Schritt, exponentieller Backoff mit Jitter, `Retry-After` hat Vorrang,
// nie über das Laufzeitbudget hinaus) werden 429-Rate-Limits, 408/409/5xx, Netzwerk-Timeouts eines Aufrufs
// (requestTimeoutMs), abgebrochene Verbindungen und beschädigte Antworten (kein JSON, keine output-Liste).
// Wiederholungen zählen nicht als Schritt (`turns`), sondern in `retries`.
// Alle Meldungen werden vor dem Schreiben von Schlüsseln bereinigt (`scrub`), auch wenn der Server sie zurückspiegelt.

import { appendFileSync, writeFileSync } from "node:fs";
import { backoffMs, classifyHttpError, retryAfterMs, scrub, type ErrorKind } from "./errors.ts";
import { buildToolEnv, createExecutor, type CommandExecutor } from "./exec.ts";
import { executeTool, TOOL_DEFINITIONS, truncate } from "./tools.ts";
import { chatRequest, chatResponse } from "./chat.ts";
import { loopbackOrigin, MODEL_ALIAS } from "../selfhosted/profile.ts";

export type { ErrorKind };

export type Limits = {
  maxSteps: number;           // API-Aufrufe pro Lauf
  maxDurationMs: number;      // Gesamtlaufzeit
  toolTimeoutMs: number;      // pro Werkzeugaufruf
  maxToolOutputChars: number; // pro Werkzeugergebnis
  maxTotalTokens: number;     // Tokenbudget (input + output, summiert über alle Aufrufe)
  maxRetries: number;         // Wiederholungen pro Schritt bei vorübergehenden Fehlern
  retryBaseDelayMs: number;   // erste Backoff-Stufe
  retryMaxDelayMs: number;    // Obergrenze einer Backoff-Stufe (Retry-After des Servers darf darüber liegen)
  requestTimeoutMs: number;   // Zeitgrenze eines einzelnen API-Aufrufs (Netzwerk-Timeout → Wiederholung)
};
export const DEFAULT_LIMITS: Limits = {
  maxSteps: 200, maxDurationMs: 80 * 60_000, toolTimeoutMs: 10 * 60_000, maxToolOutputChars: 20_000, maxTotalTokens: 5_000_000,
  maxRetries: 4, retryBaseDelayMs: 2_000, retryMaxDelayMs: 60_000, requestTimeoutMs: 10 * 60_000,
};

export type WorkerOptions = {
  protocol?: "responses" | "vllm";
  baseUrl?: string;            // Pflicht im Testmodus; sonst https://api.openai.com
  apiKey: string;
  model: string;
  instructions: string;        // Systemanweisungen
  prompt: string;              // Auftragstext
  workDir: string;
  limits?: Partial<Limits>;
  signal?: AbortSignal;        // externer Drain-Abbruch für Requests und Werkzeuge
  exec?: CommandExecutor;      // injizierbare Ausführungsschicht (Standard: spawn mit wrapperPrefix)
  wrapperPrefix?: string[];    // Drop-Wrapper vor jedem Werkzeugbefehl (#9)
  toolEnv?: Record<string, string>; // vollständige Werkzeug-Umgebung; Standard: buildToolEnv(process.env)
  logFile?: string;            // Verlauf als JSONL (ohne Schlüssel)
  resultFile?: string;         // RunResult als JSON
  sleep?: (ms: number) => Promise<void>; // injizierbar, damit Tests nicht wirklich warten
  now?: () => number;                    // injizierbare Uhr (ms), gilt für Laufzeitbudget und Backoff
  /** Rechte-Naht (#9): führt Dateizugriffe (Dateiwerkzeuge, Verlauf, Ergebnis) als Werkzeugnutzer aus. Standard: direkt. */
  asUser?: <T>(fn: () => T) => T;
};

// Ergebnisformat = `RunResult` des Anbietervertrags (runner/provider.ts, #5), strukturell gleich gehalten statt
// importiert, weil nur image/ ins Container-Image kopiert wird. Zusätzliche Felder: `stopReason` (benannte
// Abbruchursache) sowie `reasoningTokens`/`totalTokens` in der Nutzung.
// Hinweis zur Normalisierung (#10): `inputTokens` ist wie von OpenAI gemeldet INKLUSIVE der gecachten Tokens
// (`cacheReadTokens` ist ein Anteil davon); `reasoningTokens` ist ein Anteil von `outputTokens`.
export type Usage = {
  inputTokens: number | null; outputTokens: number | null;
  cacheReadTokens: number | null; cacheWriteTokens: number | null; // Cache-Schreiben meldet OpenAI nicht → null
  reasoningTokens: number | null; totalTokens: number | null;
};
/** Benannte Ursache, warum der Lauf endete. */
export type StopReason = "completed" | "max_steps" | "timeout" | "token_budget" | "api_error" | "incomplete" | "bad_response" | "tool_error";
export type RunResult = {
  isError: boolean;
  resultText: string | null;
  turns: number | null;        // API-Aufrufe
  durationMs: number | null;
  usage: Usage | null;         // Summe der gemeldeten Aufrufe; null = kein Aufruf hat Verbrauch gemeldet
  /** false, sobald ein Aufruf keinen Verbrauch gemeldet hat: usage ist dann eine Untergrenze */
  usageComplete: boolean;
  usageParts: number;          // API-Aufrufe mit Antwort
  usageUnknownParts: number;   // davon ohne Verbrauchsangabe
  costUsd: number | null;      // die Responses API meldet keine Kosten → immer null (unbekannt, nie geschätzt)
  reportedModel: string | null;
  errorKind?: ErrorKind;
  errTail: string;
  stopReason: StopReason;
  retries: number;             // Wiederholungen nach vorübergehenden API-Fehlern (zusätzliche Aufrufe)
};

const ERROR_KIND: Record<Exclude<StopReason, "completed">, ErrorKind> = {
  max_steps: "other", token_budget: "other", incomplete: "other", timeout: "timeout", api_error: "api", bad_response: "api", tool_error: "other",
};

/** Ergebnis eines einzelnen API-Aufrufs: Antwort oder klassifizierter Fehler. */
type Attempt =
  | { ok: true; resp: any }
  | { ok: false; kind: ErrorKind; retry: boolean; stopReason: Exclude<StopReason, "completed">; message: string; waitMs: number | null };

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const DEFAULT_BASE_URL = "https://api.openai.com";

/** Testmodus: unter `node --test` oder ausdrücklich gesetzt. Dann ist eine lokale Basis-URL Pflicht. */
export function isTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.NODE_TEST_CONTEXT || env.OPENAI_WORKER_TEST_MODE === "1";
}

export function resolveBaseUrl(baseUrl: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (isTestMode(env)) {
    if (!baseUrl) throw new Error("Testmodus: Basis-URL fehlt – Tests dürfen keinen echten OpenAI-Endpunkt erreichen");
    const host = new URL(baseUrl).hostname;
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
      throw new Error(`Testmodus: Basis-URL muss lokal sein, nicht ${host}`);
    }
  }
  return (baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
}

// cached/reasoning: null, sobald ein Aufruf den Anteil nicht meldet (unbekannt statt 0)
type Acc = { input: number; cached: number | null; output: number; reasoning: number | null; total: number; parts: number; unknownParts: number };

function addUsage(acc: Acc, u: any) {
  acc.parts++;
  if (!u || typeof u !== "object" || typeof u.input_tokens !== "number" || typeof u.output_tokens !== "number") {
    acc.unknownParts++;
    return;
  }
  acc.input += u.input_tokens;
  acc.output += u.output_tokens;
  const cached = u.input_tokens_details?.cached_tokens, reasoning = u.output_tokens_details?.reasoning_tokens;
  acc.cached = acc.cached !== null && typeof cached === "number" ? acc.cached + cached : null;
  acc.reasoning = acc.reasoning !== null && typeof reasoning === "number" ? acc.reasoning + reasoning : null;
  acc.total += typeof u.total_tokens === "number" ? u.total_tokens : u.input_tokens + u.output_tokens;
}

/** Summe der gemeldeten Aufrufe. Hat kein Aufruf Verbrauch gemeldet, ist sie unbekannt (null) – nie 0. */
function finalUsage(acc: Acc): Usage | null {
  if (acc.parts === acc.unknownParts) return null;
  return { inputTokens: acc.input, outputTokens: acc.output, cacheReadTokens: acc.cached, cacheWriteTokens: null,
    reasoningTokens: acc.reasoning, totalTokens: acc.total };
}

function outputText(resp: any): string {
  if (typeof resp?.output_text === "string") return resp.output_text; // SDK-Komfortfeld, falls vorhanden
  const parts: string[] = [];
  for (const item of resp?.output ?? []) {
    if (item?.type !== "message") continue;
    for (const c of item.content ?? []) if (c?.type === "output_text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.join("\n");
}

export async function runWorker(opts: WorkerOptions): Promise<RunResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const started = now();
  const limits: Limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const chat = opts.protocol === "vllm";
  const baseUrl = chat ? loopbackOrigin(opts.baseUrl) : resolveBaseUrl(opts.baseUrl);
  if (chat && opts.model !== MODEL_ALIAS) throw new Error("Selfhosting-Modell nicht freigegeben.");
  const deadline = started + limits.maxDurationMs;
  const execute = opts.exec ?? createExecutor(opts.wrapperPrefix ?? []);
  const exec: CommandExecutor = (spec) => execute({ ...spec, signal: opts.signal });
  const toolEnv = opts.toolEnv ?? buildToolEnv(process.env);
  const asUser = opts.asUser ?? (<T>(fn: () => T): T => fn());
  const clean = (t: string) => scrub(t, opts.apiKey);
  const log = (ev: Record<string, unknown>) => {
    const line = clean(JSON.stringify({ t: new Date().toISOString(), ...ev })) + "\n";
    if (opts.logFile) asUser(() => appendFileSync(opts.logFile!, line));
  };

  const acc: Acc = { input: 0, cached: 0, output: 0, reasoning: 0, total: 0, parts: 0, unknownParts: 0 };
  const input: any[] = [{ role: "user", content: chat ? clean(opts.prompt) : opts.prompt }];
  let turns = 0;
  let retries = 0;
  let uncountedChatAttempts = 0;
  let reportedModel: string | null = null;
  let lastText = "";
  let firstToolError: string | undefined;

  const finish = (stopReason: StopReason, text: string, kind?: ErrorKind): RunResult => {
    const isError = stopReason !== "completed";
    const resultText = clean(text);
    const result: RunResult = {
      isError, resultText, turns, durationMs: now() - started,
      usage: finalUsage(acc), usageComplete: acc.parts > 0 && acc.unknownParts === 0 && uncountedChatAttempts === 0,
      usageParts: acc.parts + uncountedChatAttempts, usageUnknownParts: acc.unknownParts + uncountedChatAttempts, costUsd: null, reportedModel,
      ...(stopReason !== "completed" ? { errorKind: kind ?? ERROR_KIND[stopReason] } : {}),
      errTail: isError ? resultText.slice(-1500) : "",
      stopReason, retries,
    };
    log({ type: "result", ...result });
    const json = clean(JSON.stringify(result, null, 2)) + "\n";
    if (opts.resultFile) asUser(() => writeFileSync(opts.resultFile!, json));
    return result;
  };
  const fail = (reason: Exclude<StopReason, "completed">, text: string, kind?: ErrorKind) => finish(reason, text, kind);

  const cancelled = (partial = "") => fail("timeout", `Abbruch im Sicherungsfenster.${partial ? `\n${truncate(partial, 4000)}` : ""}`);

  log({ type: "start", model: opts.model, baseUrl, limits });
  if (!opts.apiKey) {
    return fail("api_error", "Zugang fehlt: Der OpenAI-Schlüssel fehlt (leer). Es wurde keine Anfrage gesendet.", "access");
  }

  /** Ein einzelner API-Aufruf, klassifiziert. Wirft nie. */
  const attempt = async (body: unknown, step: number): Promise<Attempt> => {
    const timeoutMs = Math.max(1, Math.min(deadline - now(), limits.requestTimeoutMs));
    const transient = (kind: ErrorKind, stopReason: Exclude<StopReason, "completed">, message: string): Attempt =>
      ({ ok: false, kind, retry: true, stopReason, message, waitMs: null });
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${baseUrl}${chat ? '/v1/chat/completions' : '/v1/responses'}`, {
        ...(chat ? { redirect: 'manual' } as const : {}),
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])]),
      });
      text = await res.text();
    } catch (e: any) {
      if (e?.name === "TimeoutError") return transient("timeout", "timeout", `Zeitüberschreitung des API-Aufrufs (nach ${timeoutMs} ms)`);
      return transient("api", "api_error", `Verbindung abgebrochen oder API nicht erreichbar: ${e?.cause?.code ?? e?.message ?? e}`);
    }
    if (chat && res.status >= 300 && res.status < 400) {
      return { ok: false, kind: 'request', retry: false, stopReason: 'api_error', message: 'Selfhosting-Weiterleitung blockiert.', waitMs: null };
    }
    if (!res.ok) {
      let err: any = null;
      try { err = JSON.parse(text)?.error ?? null; } catch {}
      const serverMsg = clean(typeof err?.message === "string" ? err.message : text.slice(0, 500));
      const c = classifyHttpError(res.status, err);
      const code = typeof err?.code === "string" ? `, ${err.code}` : "";
      log({ type: "api_error", step, status: res.status, code: err?.code ?? null, kind: c.kind, retry: c.retry, message: serverMsg });
      return { ok: false, kind: c.kind, retry: c.retry, stopReason: "api_error",
        message: `${c.label} (HTTP ${res.status}${code}): ${serverMsg}`, waitMs: retryAfterMs(res.headers.get("retry-after"), now()) };
    }
    let resp: any;
    try { resp = JSON.parse(text); } catch {
      return transient("api", "bad_response", "API-Antwort ist kein gültiges JSON (beschädigt oder unvollständig übertragen)");
    }
    if (chat) {
      const parsed = chatResponse(resp, opts.model, opts.apiKey);
      return parsed ? { ok: true, resp: parsed } : transient('api', 'bad_response', 'Ungültige vLLM-Chat-Antwort');
    }
    if (!resp || typeof resp !== "object" || !Array.isArray(resp.output)) return transient("api", "bad_response", "API-Antwort ohne output-Liste");
    return { ok: true, resp };
  };

  while (true) {
    if (turns >= limits.maxSteps) {
      return fail("max_steps", `Abbruch: Schrittgrenze erreicht (${limits.maxSteps} API-Aufrufe).${lastText ? ` Letzte Antwort: ${lastText}` : ""}`);
    }
    if (acc.total >= limits.maxTotalTokens) {
      return fail("token_budget", `Abbruch: Tokenbudget erschöpft (${acc.total} von ${limits.maxTotalTokens} Tokens).`);
    }
    if (opts.signal?.aborted) return cancelled(lastText);
    if (deadline - now() <= 0) return fail("timeout", `Abbruch: Gesamtlaufzeit überschritten (${limits.maxDurationMs} ms).`);

    const body = chat ? chatRequest(opts.model, clean(opts.instructions), input) : {
      model: opts.model, instructions: opts.instructions, input, tools: TOOL_DEFINITIONS,
      parallel_tool_calls: true, store: false, include: ["reasoning.encrypted_content"],
    };
    turns++;
    log({ type: "request", step: turns, inputItems: input.length });
    let resp: any;
    for (let n = 0; ; n++) {
      const a = await attempt(body, turns);
      if (opts.signal?.aborted) { if (chat && !a.ok) uncountedChatAttempts++; return cancelled(lastText); }
      if (a.ok) { resp = a.resp; break; }
      if (chat) uncountedChatAttempts++;
      if (now() >= deadline) {
        return fail("timeout", `Abbruch: Gesamtlaufzeit überschritten (${limits.maxDurationMs} ms) während des API-Aufrufs. Letzter Fehler: ${a.message}`);
      }
      if (!a.retry) return fail(a.stopReason, a.message, a.kind);
      if (n >= limits.maxRetries) return fail(a.stopReason, `${a.message} – nach ${n} Wiederholungen aufgegeben.`, a.kind);
      const wait = a.waitMs ?? backoffMs(n, limits.retryBaseDelayMs, limits.retryMaxDelayMs);
      if (now() + wait >= deadline) {
        return fail(a.stopReason, `${a.message} – keine Wiederholung: Wartezeit ${wait} ms überschreitet das Laufzeitbudget.`, a.kind);
      }
      retries++;
      log({ type: "retry", step: turns, retry: retries, waitMs: wait, kind: a.kind, message: a.message });
      await sleep(wait);
    }
    if (typeof resp.model === "string") reportedModel = resp.model;
    addUsage(acc, resp.usage);
    const calls = resp.output.filter((i: any) => i?.type === "function_call");
    lastText = outputText(resp) || lastText;
    log({ type: "response", step: turns, status: resp.status, model: resp.model, usage: resp.usage ?? null,
      text: truncate(outputText(resp), 4000), calls: calls.map((c: any) => ({ call_id: c.call_id, name: c.name })) });

    if (resp.status === "failed") {
      return fail("api_error", `Antwort fehlgeschlagen: ${resp.error?.message ?? "unbekannt"}`);
    }
    if (resp.status === "incomplete") {
      return fail("incomplete", `Antwort unvollständig: ${resp.incomplete_details?.reason ?? "unbekannt"}`);
    }
    if (calls.length === 0) {
      // Ein Schlusswort ist kein maschinenprüfbarer Nachweis, dass fehlgeschlagene Arbeit nachgeholt wurde.
      if (firstToolError) return fail("tool_error", firstToolError);
      return finish("completed", outputText(resp));
    }

    // Antwortelemente unverändert anhängen, dann je call_id das Ergebnis (Reihenfolge wie vom Modell geliefert)
    input.push(...resp.output);
    for (const call of calls) {
      const left = deadline - now();
      if (left <= 0) return fail("timeout", `Abbruch: Gesamtlaufzeit überschritten (${limits.maxDurationMs} ms) während der Werkzeuge.`);
      const t0 = now();
      const r = await executeTool(String(call.name), String(call.arguments ?? ""), {
        workDir: opts.workDir, exec, toolEnv, asUser,
        toolTimeoutMs: Math.min(limits.toolTimeoutMs, left), maxOutputChars: limits.maxToolOutputChars,
      });
      log({ type: "tool", step: turns, call_id: call.call_id, name: call.name, arguments: truncate(String(call.arguments ?? ""), 2000),
        ok: r.ok, ms: now() - t0, output: truncate(r.output, 2000) });
      if (opts.signal?.aborted) return cancelled(r.output);
      if (chat && !r.ok) firstToolError ??= `Pflichtwerkzeug fehlgeschlagen: ${truncate(r.output, 1400)}`;
      // Zweite Linie (#9): Werkzeugergebnisse an das Modell ohne Schlüssel
      input.push({ type: "function_call_output", call_id: call.call_id, output: clean(r.output) });
    }
  }
}
