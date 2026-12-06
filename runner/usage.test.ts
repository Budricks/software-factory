// Verbrauchsausweis (#10): Normalisierung, Aggregation, Kostenschätzung. Unbekannt = null, nie 0.
// Ausführen: node --test runner/

import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateCost, fromClaudeUsage, fromResponsesUsage, fromWorkerUsage, sumKnown, sumUsage } from "./usage.ts";

test("Responses-usage: Eingabe inkl. Cache, Ausgabe inkl. Reasoning, Gesamtsumme", () => {
  assert.deepEqual(fromResponsesUsage({
    input_tokens: 1200, input_tokens_details: { cached_tokens: 1000 },
    output_tokens: 300, output_tokens_details: { reasoning_tokens: 200 }, total_tokens: 1500,
  }), { inputTokens: 1200, cachedInputTokens: 1000, cacheWriteTokens: null, outputTokens: 300, reasoningTokens: 200, totalTokens: 1500 });
});

test("Responses-usage: fehlende Details bleiben unbekannt, fehlende usage ist unbekannt", () => {
  assert.deepEqual(fromResponsesUsage({ input_tokens: 10, output_tokens: 5 }),
    { inputTokens: 10, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 5, reasoningTokens: null, totalTokens: 15 });
  assert.equal(fromResponsesUsage(undefined), null);
  assert.equal(fromResponsesUsage(null), null);
  assert.equal(fromResponsesUsage({}), null);
  assert.equal(fromResponsesUsage("kaputt"), null);
});

test("Claude-usage: Cache-Lesen und -Schreiben zählen zur Eingabe, Reasoning meldet Claude nicht", () => {
  assert.deepEqual(fromClaudeUsage({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5000, cache_creation_input_tokens: 700 }),
    { inputTokens: 5800, cachedInputTokens: 5000, cacheWriteTokens: 700, outputTokens: 20, reasoningTokens: null, totalTokens: 5820 });
});

test("Claude-usage: fehlende Cache-Felder machen die Eingabe unbekannt statt zu klein", () => {
  assert.deepEqual(fromClaudeUsage({ input_tokens: 100, output_tokens: 20 }),
    { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 20, reasoningTokens: null, totalTokens: null });
  assert.equal(fromClaudeUsage(undefined), null);
  assert.equal(fromClaudeUsage({ server_tool_use: {} }), null);
});

test("Arbeiter-Ergebnis (openai-result.json): Felder werden in die einheitliche Zählweise übernommen", () => {
  assert.deepEqual(fromWorkerUsage({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: null, reasoningTokens: 200, totalTokens: 1500 }),
    { inputTokens: 1200, cachedInputTokens: 1000, cacheWriteTokens: null, outputTokens: 300, reasoningTokens: 200, totalTokens: 1500 });
  assert.equal(fromWorkerUsage(null), null);
  assert.deepEqual(fromWorkerUsage({ inputTokens: 3, outputTokens: 4 }),
    { inputTokens: 3, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 4, reasoningTokens: null, totalTokens: 7 });
});

const call = (input: number, cached: number, output: number, reasoning: number) => fromResponsesUsage({
  input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: output, output_tokens_details: { reasoning_tokens: reasoning },
});

test("Aggregation über mehrere Aufrufe: alles bekannt → vollständige Summe", () => {
  assert.deepEqual(sumUsage([call(100, 0, 10, 4), call(300, 100, 30, 0)]), {
    usage: { inputTokens: 400, cachedInputTokens: 100, cacheWriteTokens: null, outputTokens: 40, reasoningTokens: 4, totalTokens: 440 },
    complete: true, parts: 2, unknownParts: 0,
  });
});

test("Aggregation: ein Aufruf ohne usage → Summe der bekannten, als unvollständig markiert", () => {
  assert.deepEqual(sumUsage([call(100, 0, 10, 4), null]), {
    usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: null, outputTokens: 10, reasoningTokens: 4, totalTokens: 110 },
    complete: false, parts: 2, unknownParts: 1,
  });
});

test("Aggregation: ein Feld nur teilweise gemeldet → unvollständig; nie gemeldetes Feld bleibt unbekannt", () => {
  const r = sumUsage([call(100, 20, 10, 4), fromResponsesUsage({ input_tokens: 50, output_tokens: 5 })]);
  assert.equal(r.complete, false);
  assert.equal(r.usage?.cachedInputTokens, 20);
  assert.equal(r.usage?.inputTokens, 150);
  assert.equal(r.usage?.cacheWriteTokens, null);
});

test("Aggregation über Wiederaufnahmen: Claude-Läufe ohne Reasoning-Angabe sind trotzdem vollständig", () => {
  const run = (i: number) => fromClaudeUsage({ input_tokens: i, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  const r = sumUsage([run(10), run(20), run(30)]);
  assert.equal(r.complete, true);
  assert.equal(r.usage?.inputTokens, 60);
  assert.equal(r.usage?.reasoningTokens, null);
});

test("Aggregation: nichts bekannt → unbekannt (null), nie 0", () => {
  // Ein Teil, der selbst unvollständig ist (usageComplete: false), macht die Summe unvollständig
  const part = sumUsage([call(100, 0, 10, 4), call(300, 100, 30, 0)], [false, true]);
  assert.equal(part.complete, false);
  assert.equal(part.unknownParts, 1);
  assert.equal(part.usage?.inputTokens, 400);
  assert.deepEqual(sumUsage([null, null]), { usage: null, complete: false, parts: 2, unknownParts: 2 });
  assert.deepEqual(sumUsage([]), { usage: null, complete: false, parts: 0, unknownParts: 0 });
});

// Erfundene Testpreise für ein erfundenes Modell – keine echten Preise
const pricing = {
  "test-modell": { inputPerMTok: 2, cachedInputPerMTok: 0.5, outputPerMTok: 10, source: "Testdaten", date: "2026-12-06" },
  "test-claude": { inputPerMTok: 3, cachedInputPerMTok: 0.3, cacheWritePerMTok: 3.75, outputPerMTok: 15, source: "Testdaten", date: "2026-12-06" },
};

test("Kostenschätzung: nur mit Preistabelle, als Schätzung mit Quelle gekennzeichnet", () => {
  // 1 Mio. Eingabe davon 0,4 Mio. gecacht, 0,1 Mio. Ausgabe: 0,6·2 + 0,4·0,5 + 0,1·10 = 2,4
  const u = call(1_000_000, 400_000, 100_000, 50_000);
  assert.deepEqual(estimateCost(u, ["test-modell"], pricing),
    { costEstimateUsd: 2.4, priceModel: "test-modell", priceSource: "Testdaten", priceDate: "2026-12-06" });
});

test("Kostenschätzung: Claude mit Cache-Schreiben; gemeldetes Modell vor angefordertem", () => {
  // 0,1 Mio. normal ·3 + 1 Mio. Cache-Lesen ·0,3 + 0,2 Mio. Cache-Schreiben ·3,75 + 0,01 Mio. Ausgabe ·15 = 0,3+0,3+0,75+0,15 = 1,5
  const u = fromClaudeUsage({ input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 200_000 });
  assert.equal(estimateCost(u, ["test-claude", "test-modell"], pricing)?.costEstimateUsd, 1.5);
  assert.equal(estimateCost(u, [null, "test-claude"], pricing)?.priceModel, "test-claude");
});

test("Kostenschätzung: ohne Tabelle, ohne Eintrag, ohne Quelle oder mit unbekanntem Verbrauch → unbekannt (null)", () => {
  const u = call(1000, 0, 10, 0);
  assert.equal(estimateCost(u, ["test-modell"], undefined), null);
  assert.equal(estimateCost(u, ["anderes-modell"], pricing), null);
  assert.equal(estimateCost(u, ["x"], { x: { inputPerMTok: 1, outputPerMTok: 1 } } as any), null);
  assert.equal(estimateCost(null, ["test-modell"], pricing), null);
  // Gecachter Anteil unbekannt: nicht raten
  assert.equal(estimateCost(fromResponsesUsage({ input_tokens: 10, output_tokens: 1 }), ["test-modell"], pricing), null);
  // Cache-Schreiben ohne Preis dafür: nicht raten
  const c = fromClaudeUsage({ input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 5 });
  assert.equal(estimateCost(c, ["test-modell"], pricing), null);
});

test("sumKnown: Beträge über Läufe, unbekannte Teile markieren die Summe als unvollständig", () => {
  assert.deepEqual(sumKnown([0.25, 0.5]), { value: 0.75, complete: true });
  assert.deepEqual(sumKnown([0.25, null, undefined]), { value: 0.25, complete: false });
  assert.deepEqual(sumKnown([null]), { value: null, complete: false });
  assert.deepEqual(sumKnown([]), { value: null, complete: false });
});
