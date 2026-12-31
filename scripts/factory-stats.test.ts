// factory-stats: Auswertung je Anbieter, Altzeilen ohne Anbieter zählen als Claude, unbekannt bleibt unbekannt.
// Ausführen: node --test scripts/

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "factory-stats.ts");

function stats(lines: object[], args: string[] = ["--json"]) {
  const file = join(mkdtempSync(join(tmpdir(), "sf-stats-")), "metrics.jsonl");
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const r = spawnSync(process.execPath, [script, ...args], { env: { ...process.env, FACTORY_METRICS: file }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const t = "2026-12-01T10:00:00.000Z";
// Altzeile wie vor #10: kein provider, kein usage
const legacy = { t, repo: "a/b", issue: 1, phase: "check", mode: "new", status: "approved", exitCode: 0, seconds: 60, turns: 3, costUsd: 0.5, model: "opus" };
const claudeRun = {
  ...legacy, issue: 2, provider: "claude", requestedModel: "opus", reportedModel: "claude-x", job: "a/b#2", runId: "r1",
  usage: { inputTokens: 1000, cachedInputTokens: 800, cacheWriteTokens: 100, outputTokens: 50, reasoningTokens: null, totalTokens: 1050 },
  costUsd: 0.25, costEstimateUsd: null,
};
const usageOf = (i: number, o: number) => ({ inputTokens: i, cachedInputTokens: 0, cacheWriteTokens: null, outputTokens: o, reasoningTokens: 1, totalTokens: i + o });
const openaiRun = (issue: number, usage: object | null, est: number | null) => ({
  t, repo: "a/b", issue, phase: "build", mode: "new", status: "accepting", exitCode: 0, seconds: 120, turns: 5, costUsd: null, model: "gpt-test",
  provider: "openai", requestedModel: "gpt-test", reportedModel: "gpt-test-2026", job: `a/b#${issue}`, runId: `r${issue}`, usage, costEstimateUsd: est,
});

test("Werte je Anbieter; Altzeilen ohne Anbieter zählen als Claude", () => {
  const s = JSON.parse(stats([legacy, claudeRun, openaiRun(3, usageOf(100, 10), 0.01), openaiRun(3, usageOf(200, 20), 0.02)]));
  assert.equal(s.anbieter.claude.laeufe, 2);
  assert.equal(s.anbieter.openai.laeufe, 2);
  // Claude: gemeldete Kosten bekannt, Tokens nur aus der neuen Zeile → unvollständig, Altzeile ohne Angabe
  assert.deepEqual(s.anbieter.claude.kostenGemeldetUsd, { value: 0.75, complete: true });
  assert.deepEqual(s.anbieter.claude.kostenSchaetzungUsd, { value: null, complete: false });
  assert.equal(s.anbieter.claude.tokens.usage.inputTokens, 1000);
  assert.equal(s.anbieter.claude.tokens.complete, false);
  assert.equal(s.anbieter.claude.tokens.unknownParts, 1);
  // OpenAI: zwei Läufe desselben Auftrags (Wiederaufnahme) werden summiert, keine gemeldeten Kosten
  assert.deepEqual(s.anbieter.openai.tokens, {
    usage: { inputTokens: 300, cachedInputTokens: 0, cacheWriteTokens: null, outputTokens: 30, reasoningTokens: 2, totalTokens: 330 },
    complete: true, parts: 2, unknownParts: 0,
  });
  assert.deepEqual(s.anbieter.openai.kostenGemeldetUsd, { value: null, complete: false });
  assert.equal(s.anbieter.openai.kostenSchaetzungUsd.value, 0.03);
  assert.equal(s.anbieter.openai.kostenSchaetzungUsd.complete, true);
});

test("Nur Altzeilen: alles Claude, Tokens unbekannt statt 0, gemeldete Kosten wie bisher", () => {
  const s = JSON.parse(stats([legacy, { ...legacy, issue: 9, costUsd: null }]));
  assert.deepEqual(Object.keys(s.anbieter), ["claude"]);
  assert.equal(s.anbieter.claude.tokens.usage, null);
  assert.deepEqual(s.anbieter.claude.kostenGemeldetUsd, { value: 0.5, complete: false });
  assert.equal(s.kostenGegenwertUsd, 0.5);
});

test("Textausgabe: unbekannte Werte heißen „unbekannt“, nicht 0", () => {
  const out = stats([legacy, openaiRun(3, null, null)], []);
  assert.match(out, /Anbieter Claude/);
  assert.match(out, /Anbieter OpenAI/);
  assert.match(out, /Tokens\s+unbekannt/);
  assert.match(out, /Kosten-Schätzung\s+unbekannt/);
  assert.doesNotMatch(out, /OpenAI[^\n]*\n[^\n]*0,00 \$/);
});

test("Je Auftrag: Summe über Wiederaufnahmen, unvollständige Läufe gekennzeichnet", () => {
  const partial = { ...openaiRun(3, usageOf(50, 5), 0.005), usageComplete: false };
  const s = JSON.parse(stats([openaiRun(3, usageOf(100, 10), 0.01), partial, openaiRun(4, usageOf(10, 1), null), legacy]));
  assert.equal(s.auftraege["a/b#3"].laeufe, 2);
  assert.equal(s.auftraege["a/b#3"].tokens.usage.totalTokens, 165);
  assert.equal(s.auftraege["a/b#3"].tokens.complete, false);
  assert.equal(s.auftraege["a/b#3"].tokens.unknownParts, 1);
  assert.equal(s.auftraege["a/b#3"].kostenSchaetzungUsd.value, 0.015);
  assert.equal(s.auftraege["a/b#4"].tokens.complete, true);
  assert.equal(s.auftraege["a/b#1"].tokens.usage, null); // Altzeile ohne job-Feld: Repo#Issue
  assert.equal(s.anbieter.openai.tokens.complete, false);
  const out = stats([openaiRun(3, usageOf(100, 10), 0.01), partial], []);
  assert.match(out, /a\/b#3\s+2 Läufe · OpenAI · mind\. 165 Tokens \(unvollständig\)/);
});

test("Codex-Prüfungen stehen in einem eigenen Block und verändern Laufzeit und Phasen der Agent-Läufe nicht (#172)", () => {
  const codex = (status: string, seconds: number | null, usage: object | null = usageOf(1000, 50)) => ({
    t, repo: "a/b", issue: 1, pr: 11, headSha: "a".repeat(40), round: 1, trigger: "abnahme", runId: "codex-1", status, reason: null, phase: "codex", mode: "abnahme",
    exitCode: null, seconds, turns: null, provider: "codex", model: null, requestedModel: null, reportedModel: null, job: "a/b#1", usage, usageComplete: usage !== null,
    costUsd: null, costComplete: false, costEstimateUsd: null,
  });
  const accept = { ...legacy, phase: "accept", status: "review" };
  const lines = [legacy, accept, codex("codex-pass", 600), codex("codex-fail", 300), codex("codex-nicht-ausgefuehrt", null, null)];
  const without = JSON.parse(stats([legacy, accept])), r = JSON.parse(stats(lines));
  for (const k of ["laeufe", "aufgabenBisReview", "laufzeitProAufgabeMedianSek", "pruefung", "entwicklung", "abnahme", "fehlgeschlagen", "kostenGegenwertUsd"]) assert.deepEqual(r[k], without[k], k);
  assert.equal(without.codex, undefined);
  assert.deepEqual(r.codex, { laeufe: 3, pass: 1, fail: 1, unklar: 0, nichtAusgefuehrt: 1, verworfen: 0, schnittSek: 450 });
  assert.equal(r.anbieter.codex.laeufe, 3);
  assert.equal(r.anbieter.codex.kostenGemeldetUsd.value, null);
  const text = stats(lines, []);
  assert.match(text, /Codex-Prüfung\s+3 Läufe/);
  assert.match(text, /Anbieter Codex/);
});
