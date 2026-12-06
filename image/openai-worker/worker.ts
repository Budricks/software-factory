// OpenAI-Arbeiter: mehrstufige Werkzeugschleife über die Responses API (`POST {baseUrl}/v1/responses`, nur fetch).
//
// Gesprächszustand: Wir führen die Eingabeliste selbst fort (alle `output`-Elemente einer Antwort + unsere
// `function_call_output`s werden an `input` angehängt) und senden `store: false`. Begründung: kein serverseitig
// gespeicherter Verlauf (Datenhaltung bei OpenAI minimal), jede Anfrage ist in sich vollständig und im Nachbau
// prüfbar, und es gibt keine Abhängigkeit von `previous_response_id`-Lebensdauern bei Wiederaufnahmen.
// Damit Reasoning-Modelle ihre Denkschritte über `store: false` hinweg behalten, fordern wir
// `include: ["reasoning.encrypted_content"]` an und reichen die Reasoning-Elemente unverändert zurück.
//
// Grenzen (jede mit benannter Abbruchursache `stopReason`): maxSteps → "max_steps", maxDurationMs → "timeout",
// maxTotalTokens → "token_budget". Zeit pro Werkzeug (toolTimeoutMs) und Ausgabelänge pro Werkzeugergebnis
// (maxToolOutputChars) beenden den Lauf nicht, sondern werden dem Modell im Werkzeugergebnis gemeldet.

import { appendFileSync, writeFileSync } from "node:fs";
import { buildToolEnv, createExecutor, type CommandExecutor } from "./exec.ts";
import { executeTool, TOOL_DEFINITIONS, truncate } from "./tools.ts";

export type Limits = {
  maxSteps: number;           // API-Aufrufe pro Lauf
  maxDurationMs: number;      // Gesamtlaufzeit
  toolTimeoutMs: number;      // pro Werkzeugaufruf
  maxToolOutputChars: number; // pro Werkzeugergebnis
  maxTotalTokens: number;     // Tokenbudget (input + output, summiert über alle Aufrufe)
};
export const DEFAULT_LIMITS: Limits = {
  maxSteps: 200, maxDurationMs: 80 * 60_000, toolTimeoutMs: 10 * 60_000, maxToolOutputChars: 20_000, maxTotalTokens: 5_000_000,
};

export type WorkerOptions = {
  baseUrl?: string;            // Pflicht im Testmodus; sonst https://api.openai.com
  apiKey: string;
  model: string;
  instructions: string;        // Systemanweisungen
  prompt: string;              // Auftragstext
  workDir: string;
  limits?: Partial<Limits>;
  exec?: CommandExecutor;      // injizierbare Ausführungsschicht (Standard: spawn mit wrapperPrefix)
  wrapperPrefix?: string[];    // Drop-Wrapper vor jedem Werkzeugbefehl (#9)
  toolEnv?: Record<string, string>; // vollständige Werkzeug-Umgebung; Standard: buildToolEnv(process.env)
  logFile?: string;            // Verlauf als JSONL (ohne Schlüssel)
  resultFile?: string;         // RunResult als JSON
  /** Rechte-Naht (#9): führt Dateizugriffe (Dateiwerkzeuge, Verlauf, Ergebnis) als Werkzeugnutzer aus. Standard: direkt. */
  asUser?: <T>(fn: () => T) => T;
};

const REDACTED = "[Zugangsdaten entfernt]";
/** Zweite Linie (#9): entfernt den Schlüssel und Schlüssel-Zuweisungen aus allem, was den Arbeiter verlässt. */
export function scrubKey(text: string, key: string): string {
  let t = key ? text.split(key).join(REDACTED) : text;
  t = t.replace(/(OPENAI_API_KEY|Bearer)([=:\s]+)sk-[A-Za-z0-9_-]+/g, `$1$2${REDACTED}`);
  return t;
}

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
/** Grobe Fehlerart wie im Anbietervertrag (#5). */
export type ErrorKind = "access" | "rate_limit" | "model" | "api" | "timeout" | "other";
/** Benannte Ursache, warum der Lauf endete. */
export type StopReason = "completed" | "max_steps" | "timeout" | "token_budget" | "api_error" | "incomplete" | "bad_response";
export type RunResult = {
  isError: boolean;
  resultText: string | null;
  turns: number | null;        // API-Aufrufe
  durationMs: number | null;
  usage: Usage | null;         // null = unbekannt (mind. ein Aufruf ohne Verbrauchsangabe)
  costUsd: number | null;      // die Responses API meldet keine Kosten → immer null (unbekannt, nie geschätzt)
  reportedModel: string | null;
  errorKind?: ErrorKind;
  errTail: string;
  stopReason: StopReason;
};

const ERROR_KIND: Record<Exclude<StopReason, "completed">, ErrorKind> = {
  max_steps: "other", token_budget: "other", incomplete: "other", timeout: "timeout", api_error: "api", bad_response: "api",
};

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

type Acc = { input: number; cached: number; output: number; reasoning: number; total: number; unknown: boolean };

function addUsage(acc: Acc, u: any) {
  if (!u || typeof u !== "object" || typeof u.input_tokens !== "number" || typeof u.output_tokens !== "number") {
    acc.unknown = true;
    return;
  }
  acc.input += u.input_tokens;
  acc.output += u.output_tokens;
  acc.cached += u.input_tokens_details?.cached_tokens ?? 0;
  acc.reasoning += u.output_tokens_details?.reasoning_tokens ?? 0;
  acc.total += typeof u.total_tokens === "number" ? u.total_tokens : u.input_tokens + u.output_tokens;
}

/** Fehlt bei einem Aufruf der Verbrauch, ist die Summe unbekannt (null) – nie 0. */
function finalUsage(acc: Acc, turns: number): Usage | null {
  if (acc.unknown || turns === 0) return null;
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
  const started = Date.now();
  const limits: Limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const baseUrl = resolveBaseUrl(opts.baseUrl);
  const deadline = started + limits.maxDurationMs;
  const exec = opts.exec ?? createExecutor(opts.wrapperPrefix ?? []);
  const toolEnv = opts.toolEnv ?? buildToolEnv(process.env);
  const asUser = opts.asUser ?? (<T>(fn: () => T): T => fn());
  const scrub = (t: string) => scrubKey(t, opts.apiKey);
  const log = (ev: Record<string, unknown>) => {
    const line = scrub(JSON.stringify({ t: new Date().toISOString(), ...ev })) + "\n";
    if (opts.logFile) asUser(() => appendFileSync(opts.logFile!, line));
  };

  const acc: Acc = { input: 0, cached: 0, output: 0, reasoning: 0, total: 0, unknown: false };
  const input: any[] = [{ role: "user", content: opts.prompt }];
  let turns = 0;
  let reportedModel: string | null = null;
  let lastText = "";

  const finish = (stopReason: StopReason, text: string): RunResult => {
    const resultText = scrub(text);
    const isError = stopReason !== "completed";
    const result: RunResult = {
      isError, resultText, turns, durationMs: Date.now() - started,
      usage: finalUsage(acc, turns), costUsd: null, reportedModel,
      ...(stopReason !== "completed" ? { errorKind: ERROR_KIND[stopReason] } : {}),
      errTail: isError ? resultText.slice(-1500) : "",
      stopReason,
    };
    log({ type: "result", ...result });
    const json = scrub(JSON.stringify(result, null, 2)) + "\n";
    if (opts.resultFile) asUser(() => writeFileSync(opts.resultFile!, json));
    return result;
  };
  const fail = (reason: Exclude<StopReason, "completed">, text: string) => finish(reason, text);

  log({ type: "start", model: opts.model, baseUrl, limits });

  while (true) {
    if (turns >= limits.maxSteps) {
      return fail("max_steps", `Abbruch: Schrittgrenze erreicht (${limits.maxSteps} API-Aufrufe).${lastText ? ` Letzte Antwort: ${lastText}` : ""}`);
    }
    if (acc.total >= limits.maxTotalTokens) {
      return fail("token_budget", `Abbruch: Tokenbudget erschöpft (${acc.total} von ${limits.maxTotalTokens} Tokens).`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return fail("timeout", `Abbruch: Gesamtlaufzeit überschritten (${limits.maxDurationMs} ms).`);

    const body = {
      model: opts.model, instructions: opts.instructions, input, tools: TOOL_DEFINITIONS,
      parallel_tool_calls: true, store: false, include: ["reasoning.encrypted_content"],
    };
    turns++;
    log({ type: "request", step: turns, inputItems: input.length });
    let resp: any;
    try {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(remaining),
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 500);
        try { msg = JSON.parse(text)?.error?.message ?? msg; } catch {}
        log({ type: "api_error", step: turns, status: res.status, message: msg });
        return fail("api_error", `API-Fehler ${res.status}: ${msg}`);
      }
      try { resp = JSON.parse(text); } catch {
        return fail("bad_response", "API-Antwort ist kein gültiges JSON");
      }
    } catch (e: any) {
      if (e?.name === "TimeoutError" || Date.now() >= deadline) {
        return fail("timeout", `Abbruch: Gesamtlaufzeit überschritten (${limits.maxDurationMs} ms) während des API-Aufrufs.`);
      }
      return fail("api_error", `API nicht erreichbar: ${e?.cause?.code ?? e?.message ?? e}`);
    }

    if (!resp || typeof resp !== "object" || !Array.isArray(resp.output)) {
      return fail("bad_response", "API-Antwort ohne output-Liste");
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
    if (calls.length === 0) return finish("completed", outputText(resp));

    // Antwortelemente unverändert anhängen, dann je call_id das Ergebnis (Reihenfolge wie vom Modell geliefert)
    input.push(...resp.output);
    for (const call of calls) {
      const left = deadline - Date.now();
      if (left <= 0) return fail("timeout", `Abbruch: Gesamtlaufzeit überschritten (${limits.maxDurationMs} ms) während der Werkzeuge.`);
      const t0 = Date.now();
      const r = await executeTool(String(call.name), String(call.arguments ?? ""), {
        workDir: opts.workDir, exec, toolEnv, asUser,
        toolTimeoutMs: Math.min(limits.toolTimeoutMs, left), maxOutputChars: limits.maxToolOutputChars,
      });
      log({ type: "tool", step: turns, call_id: call.call_id, name: call.name, arguments: truncate(String(call.arguments ?? ""), 2000),
        ok: r.ok, ms: Date.now() - t0, output: truncate(r.output, 2000) });
      input.push({ type: "function_call_output", call_id: call.call_id, output: scrub(r.output) });
    }
  }
}
