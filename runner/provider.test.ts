// Anbietervertrag: Claude-Adapter (ohne Docker, ohne Netz, ohne echte Zugangsdaten).
// Ausführen: node --test runner/

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProvider, providerOf } from "./provider.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-provider-"));
const claude = getProvider("claude");
const base = { model: "opus" } as any;

test("Ohne Anbieterangabe ist Claude der Anbieter", () => {
  assert.equal(providerOf(undefined), "claude");
  assert.equal(providerOf({}), "claude");
  assert.equal(getProvider(undefined).id, "claude");
});

test("Nicht angebundener Anbieter wird abgelehnt statt still auf Claude zu fallen", () => {
  assert.throws(() => getProvider("gemini" as any), /nicht angebunden/);
});

test("Claude: Zugang ist OAuth-Token oder API-Key, nur Namen gehen an docker", () => {
  assert.match(claude.checkAccess({}) ?? "", /Weder CLAUDE_CODE_OAUTH_TOKEN noch ANTHROPIC_API_KEY/);
  assert.equal(claude.checkAccess({ ANTHROPIC_API_KEY: "k" }), null);
  const both = claude.containerEnv(base, { provider: "claude" }, { CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" });
  assert.deepEqual(both, { model: "opus", env: ["CLAUDE_CODE_OAUTH_TOKEN"], args: [], processEnv: {} });
  assert.deepEqual(claude.containerEnv(base, { provider: "claude", model: "sonnet" }, { ANTHROPIC_API_KEY: "k" }).env, ["ANTHROPIC_API_KEY"]);
  assert.equal(claude.containerEnv(base, { provider: "claude", model: "sonnet" }, {}).model, "sonnet");
});

test("Claude: Ergebnis aus der letzten Zeile von claude.jsonl im einheitlichen Format", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), '{"type":"system"}\n' + JSON.stringify({
    type: "result", is_error: false, result: "fertig", num_turns: 12, duration_ms: 125000, total_cost_usd: 1.5,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
    modelUsage: { "claude-opus-4-1": {} },
  }) + "\n");
  writeFileSync(join(d, "claude.err"), "warnung");
  assert.deepEqual(claude.readResult(d), {
    isError: false, resultText: "fertig", turns: 12, durationMs: 125000, costUsd: 1.5,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 7 },
    reportedModel: "claude-opus-4-1", errTail: "warnung",
  });
});

test("Claude: fehlende oder kaputte Ausgabe heißt unbekannt (null), nie 0", () => {
  const d = tmp();
  assert.deepEqual(claude.readResult(d), {
    isError: false, resultText: null, turns: null, durationMs: null, costUsd: null, usage: null, reportedModel: null, errTail: "",
  });
  writeFileSync(join(d, "claude.jsonl"), "{kaputt\n");
  assert.equal(claude.readResult(d).turns, null);
});

test("Claude: gemeldeter Fehler wird als Fehler mit Fehlerart ausgewiesen", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 3 }) + "\n");
  const r = claude.readResult(d);
  assert.equal(r.isError, true);
  assert.equal(r.errorKind, "other");
});

test("OpenAI: Zugang ist eine lesbare Zugangsdatei (Config openaiKeyFile), kein Wert in der Kommandozeile", () => {
  const openai = getProvider("openai");
  const d = tmp();
  assert.match(openai.checkAccess({}, { openaiKeyFile: join(d, "fehlt.key") } as any) ?? "", /fehlt oder ist nicht lesbar/);
  assert.match(openai.checkAccess({}, { openaiKeyFile: d } as any) ?? "", /keine normale Datei/);
  writeFileSync(join(d, "openai.key"), "sk-test-synthetisch");
  assert.equal(openai.checkAccess({}, { openaiKeyFile: join(d, "openai.key") } as any), null);
  // Das Modell kommt aus der Auswahl, sonst aus dem Standardmodell der Config; kein Claude-Zugang im Container
  const cfg = { model: "opus", openai: { models: ["m1", "m2"], defaultModel: "m1" } } as any;
  assert.deepEqual(openai.containerEnv(cfg, { provider: "openai", model: "m2" }, { CLAUDE_CODE_OAUTH_TOKEN: "t" }),
    { model: "m2", env: [], args: [], processEnv: {} });
  assert.equal(openai.containerEnv(cfg, { provider: "openai" }).model, "m1");
});

test("OpenAI: Abbruchmeldung des Jobs (openai.err) erreicht die Auswertung; kein Ergebnis heißt unbekannt", () => {
  const d = tmp();
  writeFileSync(join(d, "openai.err"), "Anbieter OpenAI ist in diesem Job-Image noch nicht angebunden.");
  const r = getProvider("openai").readResult(d);
  assert.match(r.errTail, /noch nicht angebunden/);
  assert.equal(r.usage, null);
  assert.equal(r.costUsd, null);
});
