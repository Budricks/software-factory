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
  assert.throws(() => getProvider("openai"), /nicht angebunden/);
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
