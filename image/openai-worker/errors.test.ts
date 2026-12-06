// Fehlerbilder der Responses API (#8) – ausschließlich gegen den lokalen Nachbau (fake-api.ts).
// Nicht wiederholbare Fehler: genau ein Aufruf. Wiederholbare: höchstens 1 + maxRetries Aufrufe, Backoff über
// injizierte sleep/Uhr (die Tests warten nicht wirklich), Retry-After wird respektiert, das Laufzeitbudget gilt.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiError, message, respond, startFakeApi, type ScriptStep } from "./fake-api.ts";
import { runWorker, type WorkerOptions } from "./worker.ts";

const KEY = "sk-proj-TESTONLY-0123456789abcdefghijKLMNOP";

/** Virtuelle Uhr: sleep rückt die Uhr vor, statt zu warten. */
function clock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return { sleeps, now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; } };
}

async function run(script: ScriptStep[], extra: Partial<WorkerOptions> = {}) {
  const api = await startFakeApi(script);
  const c = clock();
  const out = mkdtempSync(join(tmpdir(), "sf-oai-err-"));
  try {
    const r = await runWorker({
      baseUrl: api.baseUrl, apiKey: KEY, model: "gpt-test", instructions: "", prompt: "p", workDir: out,
      resultFile: join(out, "result.json"), logFile: join(out, "log.jsonl"),
      sleep: c.sleep, now: c.now, ...extra,
      limits: { maxRetries: 3, retryBaseDelayMs: 100, retryMaxDelayMs: 2000, ...(extra.limits ?? {}) },
    });
    const files = readFileSync(join(out, "result.json"), "utf8") + readFileSync(join(out, "log.jsonl"), "utf8");
    return { r, calls: api.calls, sleeps: c.sleeps, files };
  } finally { await api.close(); }
}

const ok = () => respond([message("fertig")]);

// ---------- Nicht wiederholen: genau ein Aufruf ----------

const permanent: [string, ScriptStep, string, RegExp][] = [
  ["401 ungültiger Schlüssel", apiError(401, "Incorrect API key provided", { code: "invalid_api_key", type: "invalid_request_error" }), "access", /Zugang abgelehnt/],
  ["403 keine Berechtigung", apiError(403, "Country, region, or territory not supported", { code: "unsupported_country_region_territory" }), "access", /Keine Berechtigung/],
  ["ungültiges Modell (404)", apiError(404, "The model `gpt-nope` does not exist or you do not have access to it.", { code: "model_not_found" }), "model", /Modell/],
  ["ungültiges Modell (400, param model)", apiError(400, "Invalid model", { param: "model", type: "invalid_request_error" }), "model", /Modell/],
  ["429 insufficient_quota", apiError(429, "You exceeded your current quota", { code: "insufficient_quota", type: "insufficient_quota" }), "budget", /Guthaben/],
  ["429 credit_balance_exhausted", apiError(429, "Your organization has no prepaid credits remaining.", { code: "credit_balance_exhausted" }), "budget", /Guthaben/],
  ["429 project_spend_limit_exceeded", apiError(429, "Your project reached its enforced spend limit.", { code: "project_spend_limit_exceeded" }), "budget", /Guthaben/],
  ["400 ungültige Anfrage", apiError(400, "Unknown parameter: 'foo'", { type: "invalid_request_error", param: "foo" }), "request", /Ungültige Anfrage/],
];

for (const [name, step, kind, msg] of permanent) {
  test(`nicht wiederholen: ${name} → genau ein Aufruf, Fehlerart ${kind}`, async () => {
    const { r, calls, sleeps } = await run([step, ok()]);
    assert.equal(calls, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(r.isError, true);
    assert.equal(r.errorKind, kind);
    assert.equal(r.stopReason, "api_error");
    assert.equal(r.retries, 0);
    assert.match(r.resultText!, msg);
  });
}

// ---------- Begrenzt wiederholen ----------

const transient: [string, () => ScriptStep, string, string][] = [
  ["429 Rate-Limit", () => apiError(429, "Rate limit reached for requests", { code: "rate_limit_exceeded", type: "requests" }), "rate_limit", "api_error"],
  ["429 slow_down", () => apiError(429, "Your request rate increased too quickly.", { code: "slow_down", type: "rate_limit_error" }), "rate_limit", "api_error"],
  ["500", () => apiError(500, "The server had an error while processing your request", { type: "server_error" }), "api", "api_error"],
  ["503", () => apiError(503, "The requested model is temporarily overloaded.", { code: "server_is_overloaded", type: "service_unavailable_error" }), "api", "api_error"],
  ["beschädigte Antwort (kein JSON)", () => ({ status: 200, raw: '{"id":"resp_1","output":[{"type":"mess' }), "api", "bad_response"],
  ["Antwort ohne output", () => ({ status: 200, body: { id: "resp_1", object: "response" } }), "api", "bad_response"],
  ["abgebrochene Verbindung", () => ({ destroy: true }), "api", "api_error"],
  ["mitten im Körper abgebrochene Antwort", () => ({ status: 200, body: respond([message("x".repeat(5000))]), partial: true }), "api", "api_error"],
];

for (const [name, step, kind, stop] of transient) {
  test(`wiederholen: ${name} → nach Fehler(n) Erfolg`, async () => {
    const { r, calls, sleeps } = await run([step(), step(), ok()]);
    assert.equal(r.isError, false, JSON.stringify(r));
    assert.equal(r.resultText, "fertig");
    assert.equal(calls, 3);
    assert.equal(r.retries, 2);
    assert.equal(r.turns, 1); // Wiederholungen zählen nicht als Schritte
    assert.equal(sleeps.length, 2);
  });

  test(`wiederholen: ${name} → höchstens 1 + maxRetries Aufrufe, dann Fehlerart ${kind}`, async () => {
    const { r, calls } = await run([step(), step(), step(), step(), step(), ok()]);
    assert.equal(calls, 4);
    assert.equal(r.isError, true);
    assert.equal(r.errorKind, kind);
    assert.equal(r.stopReason, stop);
    assert.equal(r.retries, 3);
    assert.match(r.resultText!, /3 Wiederholungen/);
  });
}

test("Backoff wächst exponentiell, mit Obergrenze", async () => {
  const e = () => apiError(500, "kaputt");
  const { sleeps } = await run([e(), e(), e(), e(), e(), e(), ok()], { limits: { maxRetries: 6, retryBaseDelayMs: 100, retryMaxDelayMs: 1000 } });
  assert.equal(sleeps.length, 6);
  // Jitter: jede Wartezeit liegt zwischen halber und voller Stufe (100, 200, 400, 800, 1000, 1000)
  const caps = [100, 200, 400, 800, 1000, 1000];
  sleeps.forEach((s, i) => assert.ok(s >= caps[i] / 2 && s <= caps[i], `Wartezeit ${i}: ${s}`));
});

test("Retry-After (Sekunden) wird respektiert", async () => {
  const { r, sleeps } = await run([apiError(429, "Rate limit", { code: "rate_limit_exceeded" }, { "retry-after": "7" }), ok()],
    { limits: { retryMaxDelayMs: 1000 } });
  assert.equal(r.isError, false);
  assert.deepEqual(sleeps, [7000]);
});

test("Retry-After als HTTP-Datum wird respektiert", async () => {
  const c = clock();
  const at = new Date(c.now() + 5000).toUTCString();
  const { sleeps } = await run([apiError(503, "überlastet", {}, { "retry-after": at }), ok()]);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 4000 && sleeps[0] <= 5000, String(sleeps[0]));
});

test("Wartezeit jenseits des Laufzeitbudgets: keine Wiederholung, Abbruch mit Fehlerart des letzten Fehlers", async () => {
  const { r, calls, sleeps } = await run([apiError(429, "Rate limit", { code: "rate_limit_exceeded" }, { "retry-after": "120" }), ok()],
    { limits: { maxDurationMs: 60_000 } });
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(r.errorKind, "rate_limit");
  assert.match(r.resultText!, /Laufzeitbudget/);
});

test("Netzwerk-Timeout eines einzelnen Aufrufs wird wiederholt; danach Fehlerart timeout", async () => {
  const hang = () => ({ delayMs: 400, body: respond([message("zu spät")]) });
  const res = await run([hang(), ok()], { limits: { requestTimeoutMs: 100 } });
  assert.equal(res.r.isError, false, JSON.stringify(res.r));
  assert.equal(res.calls, 2);
  const res2 = await run([hang(), hang(), hang(), hang()], { limits: { requestTimeoutMs: 100, maxRetries: 2 } });
  assert.equal(res2.calls, 3);
  assert.equal(res2.r.errorKind, "timeout");
  assert.equal(res2.r.stopReason, "timeout");
});

// ---------- Fehlender Schlüssel ----------

test("fehlender Schlüssel: kein API-Aufruf, Fehlerart access", async () => {
  const { r, calls } = await run([ok()], { apiKey: "" });
  assert.equal(calls, 0);
  assert.equal(r.isError, true);
  assert.equal(r.errorKind, "access");
  assert.match(r.resultText!, /Schlüssel fehlt/);
});

// ---------- Keine Zugangswerte in Meldungen ----------

test("vom Server zurückgespiegelter Schlüssel landet weder im Ergebnis noch im Verlauf", async () => {
  for (const [status, code] of [[401, "invalid_api_key"], [429, "insufficient_quota"], [400, undefined]] as const) {
    const { r, files } = await run([apiError(status, `Incorrect API key provided: ${KEY}. Key sk-proj-ANDERER-abcdefgh1234 ebenfalls`, { code })]);
    assert.equal(r.isError, true);
    assert.ok(!files.includes(KEY), `HTTP ${status}: Schlüssel in Dateien`);
    assert.ok(!files.includes("sk-proj-ANDERER"), `HTTP ${status}: Schlüsselformat in Dateien`);
    assert.ok(!JSON.stringify(r).includes("TESTONLY"));
  }
});

test("zurückgespiegelter Schlüssel auch nach erschöpften Wiederholungen nicht im Ergebnis", async () => {
  const e = () => apiError(500, `boom ${KEY}`);
  const { r, files } = await run([e(), e(), e(), e()]);
  assert.equal(r.errorKind, "api");
  assert.ok(!files.includes("TESTONLY"));
});
