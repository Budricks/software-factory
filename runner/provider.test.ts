// Anbietervertrag: Claude-Adapter (ohne Docker, ohne Netz, ohne echte Zugangsdaten).
// Ausführen: node --test runner/

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, copyFileSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProvider, providerOf, STEP_SCAN_BYTES } from "./provider.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-provider-"));
const claude = getProvider("claude");
const base = { model: "opus" } as any;

const fixture = (name: string) => join(import.meta.dirname, "fixtures", name);
test("Claude: Anthropic-Guthabenfehler im JSONL-Ergebnis", () => {
  const dir = tmp();
  copyFileSync(fixture("claude-credit-result.jsonl"), join(dir, "claude.jsonl"));
  assert.equal(claude.readResult(dir).errorKind, "budget");
});

test("Claude: HV-Wochenlimit aus stderr, nicht ein allgemeiner HTTP 429", () => {
  const dir = tmp();
  copyFileSync(fixture("claude-usage-limit.err"), join(dir, "claude.err"));
  assert.equal(claude.readResult(dir, 1).errorKind, "limit");
  assert.equal(claude.readResult(dir, 0).errorKind, undefined);
  writeFileSync(join(dir, "claude.err"), "HTTP 429 rate_limit_error");
  assert.notEqual(claude.readResult(dir, 1).errorKind, "limit");
});

test("Claude: Reset als ISO-Zeit im Fehler und als Unix-Zeit im abgelehnten Rate-Limit-Ereignis", () => {
  const dir = tmp();
  const reset = "2026-12-09T20:00:00Z";
  const file = join(dir, "claude.jsonl");
  writeFileSync(file, JSON.stringify({ is_error: true, result: `Usage limit reached (seven_day), resets at ${reset}` }));
  assert.equal(claude.readResult(dir).resetAt, Date.parse(reset));
  writeFileSync(file, JSON.stringify({ type: "result", is_error: true, errors: [`Usage limit reached, resetsAt: ${reset}`] }));
  assert.equal(claude.readResult(dir).resetAt, Date.parse(reset));
  writeFileSync(file, [
    { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.parse(reset) / 1000 } },
    { type: "result", is_error: true, result: "API Error: 429 usage_limit_reached" },
  ].map((v) => JSON.stringify(v)).join("\n"));
  assert.equal(claude.readResult(dir).resetAt, Date.parse(reset));
});

test("Claude: mehrzeiliger Reset bleibt auf den zugehörigen Fehler beschränkt", () => {
  const dir = tmp();
  const file = join(dir, "claude.jsonl");
  const reset = "2026-12-09T20:00:00Z";
  const limit = "Usage limit reached (seven_day)";
  const continuation = `Resets at ${reset}`;
  const message = `${limit}\n${continuation}`;
  const read = (fields: object) => {
    writeFileSync(file, JSON.stringify({ type: "result", ...fields }));
    return claude.readResult(dir, 1);
  };
  assert.equal(read({ subtype: "factory-total", is_error: true, errors: [message] }).resetAt, Date.parse(reset));
  const separate = read({ subtype: "factory-total", is_error: true, result: message, errors: [limit, continuation] });
  assert.equal(separate.errorKind, "limit");
  assert.equal(separate.resetAt, undefined);
  const successful = read({ is_error: false, result: message });
  assert.equal(successful.errorKind, undefined);
  assert.equal(successful.resetAt, undefined);
});

test("Ohne Anbieterangabe ist Claude der Anbieter", () => {
  assert.equal(providerOf(undefined), "claude");
  assert.equal(providerOf({}), "claude");
  assert.equal(getProvider(undefined).id, "claude");
});

test("Anbieter-Label: bekannte Werte übernommen, unbekannte abgelehnt statt umgedeutet", () => {
  assert.equal(providerOf({ "sf.provider": "openai" }), "openai");
  assert.throws(() => providerOf({ "sf.provider": "gemini" }), /Unbekannter Anbieter/);
  assert.throws(() => providerOf({ "sf.provider": 3 }), /Unbekannter Anbieter/);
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
    modelUsage: { "claude-opus-4-1": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 7 } },
  }) + "\n");
  writeFileSync(join(d, "claude.err"), "warnung");
  assert.deepEqual(claude.readResult(d), {
    isError: false, resultText: "fertig", turns: 12, durationMs: 125000, costUsd: 1.5,
    usage: { inputTokens: 112, cachedInputTokens: 5, cacheWriteTokens: 7, outputTokens: 20, reasoningTokens: null, totalTokens: 132 },
    reportedModel: "claude-opus-4-1", errTail: "warnung",
  });
});

// #86: Einzelaufrufe (Prüfung, Abnahme, Läufe außerhalb des Bau-Workflows) zählen Tokens wie die Bauschritte aus modelUsage.
// usage einer Ergebniszeile gilt nur für die letzte Runde (Befund hausverwaltung#276: 6.583 statt 12.721 Ausgabe-Tokens).
const callLine = (extra: Record<string, unknown>) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "fertig",
  num_turns: 9, duration_ms: 60000, total_cost_usd: 0.75, usage: { input_tokens: 3, output_tokens: 6583, cache_read_input_tokens: 10, cache_creation_input_tokens: 20 },
  ...extra }) + "\n";

test("#86 Einzelaufruf: Tokens aus modelUsage aller Modelle, nicht aus usage der letzten Runde", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), '{"type":"system"}\n' + callLine({ modelUsage: {
    "test-claude": { inputTokens: 40, outputTokens: 12000, cacheReadInputTokens: 5000, cacheCreationInputTokens: 700, costUSD: 0.7 },
    "test-haiku": { inputTokens: 2, outputTokens: 721, cacheReadInputTokens: 100, cacheCreationInputTokens: 30, costUSD: 0.05 } } }));
  const r = claude.readResult(d);
  assert.deepEqual(r.usage, { inputTokens: 42 + 5100 + 730, cachedInputTokens: 5100, cacheWriteTokens: 730, outputTokens: 12721,
    reasoningTokens: null, totalTokens: 42 + 5100 + 730 + 12721 });
  assert.notEqual(r.usageComplete, false);
  assert.equal(r.usageGaps, undefined);
  // Kosten und gemeldetes Modell unverändert
  assert.equal(r.costUsd, 0.75);
  assert.equal(r.reportedModel, "test-claude");
});

test("#86 Einzelaufruf ohne modelUsage: usage der letzten Runde zählt nicht als vollständig, Lücke benannt", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), callLine({}));
  const r = claude.readResult(d);
  assert.equal(r.usage, null);
  assert.equal(r.usageComplete, false);
  assert.deepEqual(r.usageGaps, [{ step: "aufruf", missing: ["modelUsage"] }]);
  assert.equal(r.costUsd, 0.75);
});

test("#86 Einzelaufruf: fehlt einem Modell ein Tokenfeld, ist der Verbrauch unvollständig", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), callLine({ modelUsage: {
    "test-claude": { inputTokens: 40, outputTokens: 12000, cacheReadInputTokens: 5000, cacheCreationInputTokens: 700 },
    "test-haiku": { inputTokens: 2, outputTokens: 721, cacheCreationInputTokens: 30 } } }));
  const r = claude.readResult(d);
  assert.equal(r.usageComplete, false);
  assert.deepEqual(r.usageGaps, [{ step: "aufruf", missing: ["modelUsage.cacheReadInputTokens"] }]);
  // Ohne Cache-Lesen ist die Eingabe unbekannt (nie zu klein), die Ausgabe bleibt bekannt
  assert.equal(r.usage?.inputTokens, null);
  assert.equal(r.usage?.outputTokens, 12721);
});

test("Claude: fehlende oder kaputte Ausgabe heißt unbekannt (null), nie 0", () => {
  const d = tmp();
  assert.deepEqual(claude.readResult(d), {
    isError: false, resultText: null, turns: null, durationMs: null, costUsd: null, usage: null, reportedModel: null, errTail: "",
  });
  writeFileSync(join(d, "claude.jsonl"), "{kaputt\n");
  assert.equal(claude.readResult(d).turns, null);
});

test("#88 unlesbare letzte Zeile: Ergebnis aus der letzten lesbaren Zeile, Lücke „protokoll“ ohne Inhalt, Verbrauch unvollständig", () => {
  const d = tmp();
  const total = { type: "result", subtype: "factory-total", is_error: false, result: "fertig", num_turns: 3, total_cost_usd: 2.5,
    usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
    modelUsage: { "test-claude": {} }, usageGaps: [{ step: "finish", missing: ["unreadableLines"] }] };
  writeFileSync(join(d, "claude.jsonl"), '{"type":"system"}\n' + JSON.stringify(total) + "\nGeheimer Text {abgeschnit\n\n");
  const r = claude.readResult(d);
  assert.equal(r.costUsd, 2.5);
  assert.equal(r.turns, 3);
  assert.equal(r.resultText, "fertig");
  assert.equal(r.usage?.outputTokens, 2);
  assert.equal(r.usageComplete, false);
  assert.deepEqual(r.usageGaps, [{ step: "finish", missing: ["unreadableLines"] }, { step: "protokoll", missing: ["unreadableLines"] }]);
  assert.ok(!JSON.stringify(r).includes("Geheimer"));
  // Ohne unlesbare Zeile keine zusätzliche Lücke
  writeFileSync(join(d, "claude.jsonl"), JSON.stringify({ ...total, usageGaps: [] }) + "\n");
  assert.equal(claude.readResult(d).usageGaps, undefined);
});

test("#89 costComplete: aus der Gesamtzeile, bei älteren Gesamtzeilen aus den Lücken; unlesbares Ende macht Kosten unvollständig", () => {
  const d = tmp();
  const total = { type: "result", subtype: "factory-total", result: "fertig", total_cost_usd: 2, usageGaps: [] as object[] };
  const read = (lines: string[]) => { writeFileSync(join(d, "claude.jsonl"), lines.join("\n") + "\n"); return claude.readResult(d); };
  assert.equal(read([JSON.stringify({ ...total, costComplete: true })]).costComplete, undefined);
  assert.equal(read([JSON.stringify({ ...total, costComplete: false })]).costComplete, false);
  // Ältere Gesamtzeile ohne costComplete: Schritt ohne Ergebniszeile bzw. mit unlesbaren Zeilen → Untergrenze
  assert.equal(read([JSON.stringify(total)]).costComplete, undefined);
  assert.equal(read([JSON.stringify({ ...total, usageGaps: [{ step: "finish", missing: ["result"] }] })]).costComplete, false);
  assert.equal(read([JSON.stringify({ ...total, usageGaps: [{ step: "finish", missing: ["modelUsage"] }] })]).costComplete, undefined);
  assert.equal(read([JSON.stringify({ ...total, costComplete: true }), "kaputt {"]).costComplete, false);
  assert.equal(read([JSON.stringify({ ...total, costComplete: true })]).costUsd, 2);
});

// ---------- Review: Zeitlimit-Auswertung (sumSteps) speicherschonend, Lücken richtig benannt ----------
const stepLine = (cost: number, out: number) => JSON.stringify({ type: "factory-step", step: "implement",
  reported: { type: "result", total_cost_usd: cost, num_turns: 1, duration_ms: 1000,
    modelUsage: { "test-claude": { inputTokens: 1, outputTokens: out, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } } });

test("Review: gekürzt gelesene claude.jsonl heißt Lücke „protokoll“ mit „truncated“, nicht „unreadableLines“", () => {
  const d = tmp();
  const file = join(d, "claude.jsonl");
  // Erste Schrittzeile, dann mehr als STEP_SCAN_BYTES (dünn besetzte Datei), dann die zweite Schrittzeile und ein angefangener Schritt
  writeFileSync(file, stepLine(1, 100) + "\n");
  truncateSync(file, STEP_SCAN_BYTES + 1000);
  appendFileSync(file, "\n" + stepLine(2, 200) + "\n" + JSON.stringify({ type: "system", subtype: "init" }) + "\n");
  const r = claude.readResult(d, 137);
  assert.equal(r.costUsd, 2);
  assert.equal(r.usage?.outputTokens, 200);
  assert.equal(r.costComplete, false);
  assert.deepEqual(r.usageGaps, [{ step: "abgebrochen", missing: ["result"] }, { step: "protokoll", missing: ["truncated"] }]);
});

test("Review: Zeitlimit-Zweig benennt unlesbare Zeilen am Dateiende als Lücke", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), [stepLine(1, 100), "Geheimer Text {abgeschnit", "[1]"].join("\n") + "\n");
  const r = claude.readResult(d, 137);
  assert.equal(r.costUsd, 1);
  assert.equal(r.costComplete, false);
  assert.ok(r.usageGaps?.some((g) => g.missing.includes("unreadableLines")), JSON.stringify(r.usageGaps));
  assert.ok(!JSON.stringify(r).includes("Geheimer"));
});

test("Review: Zeitlimit-Zweig mit überlanger unlesbarer letzter Zeile: gekürzt im angefangenen Schritt und unlesbar im Protokoll", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), stepLine(1, 100) + "\n" + "{kaputt " + "x".repeat(17_000_000));
  const r = claude.readResult(d, 137);
  assert.equal(r.costUsd, 1);
  assert.deepEqual(r.usageGaps, [{ step: "abgebrochen", missing: ["result", "truncated"] }, { step: "protokoll", missing: ["unreadableLines"] }]);
});

test("Review: große claude.jsonl ohne Schrittzeilen (improve.sh) wird mit wenig Speicher ausgewertet", () => {
  const d = tmp();
  const file = join(d, "claude.jsonl");
  const chunk = (JSON.stringify({ type: "assistant", message: { content: "x".repeat(1000) } }) + "\n").repeat(1000); // ~1 MB
  writeFileSync(file, "");
  for (let i = 0; i < 120; i++) appendFileSync(file, chunk);
  appendFileSync(file, JSON.stringify({ type: "result", total_cost_usd: 0.5, num_turns: 2, duration_ms: 3000 }) + "\n");
  // Eigener Prozess: Spitzenwert des Speichers (maxRSS) vor und nach der Auswertung. Die ganze Datei als Buffer, String und Zeilen
  // läge bei mehreren hundert MB; zeilenweise in Blöcken bleibt der Zuwachs klein.
  const script = `const { getProvider } = await import(${JSON.stringify(join(import.meta.dirname, "provider.ts"))});
    const before = process.resourceUsage().maxRSS;
    const r = getProvider("claude").readResult(${JSON.stringify(d)});
    const grownMb = (process.resourceUsage().maxRSS - before) / 1024;
    process.stdout.write(JSON.stringify({ cost: r.costUsd, turns: r.turns, grownMb }));`;
  const out = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  assert.deepEqual({ cost: out.cost, turns: out.turns }, { cost: 0.5, turns: 2 });
  assert.ok(out.grownMb < 40, `Speicherzuwachs ${Math.round(out.grownMb)} MB`);
});

test("Claude: gemeldeter Fehler wird als Fehler mit Fehlerart ausgewiesen", () => {
  const d = tmp();
  writeFileSync(join(d, "claude.jsonl"), JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 3 }) + "\n");
  const r = claude.readResult(d);
  assert.equal(r.isError, true);
  assert.equal(r.errorKind, "other");
});

const SYNTH_KEY = "sk-proj-SYNTHETISCH-provider-0000000000";
const keyFileWith = (mode: number, content = SYNTH_KEY + "\n") => {
  const f = join(tmp(), "openai.key");
  writeFileSync(f, content);
  chmodSync(f, mode);
  return f;
};

test("OpenAI-Zugangsdatei: fehlt, ist keine normale Datei, ein Symlink oder leer → verständlicher Fehler vor dem Start", () => {
  const openai = getProvider("openai");
  const d = tmp();
  assert.match(openai.checkAccess({}, { openaiKeyFile: join(d, "fehlt.key") } as any) ?? "", /fehlt\.key fehlt.*openaiKeyFile/);
  assert.match(openai.checkAccess({}, { openaiKeyFile: d } as any) ?? "", /keine normale Datei/);
  const real = keyFileWith(0o600);
  symlinkSync(real, join(d, "link.key"));
  assert.match(openai.checkAccess({}, { openaiKeyFile: join(d, "link.key") } as any) ?? "", /Symlink/);
  assert.match(openai.checkAccess({}, { openaiKeyFile: keyFileWith(0o600, "\n") } as any) ?? "", /leer/);
});

test("OpenAI-Zugangsdatei: Rechte offener als 0600 werden abgelehnt, 0600 und 0400 akzeptiert", () => {
  const openai = getProvider("openai");
  for (const mode of [0o644, 0o640, 0o604, 0o660, 0o666, 0o700, 0o610]) {
    assert.match(openai.checkAccess({}, { openaiKeyFile: keyFileWith(mode) } as any) ?? "", /Rechte.*zu offen.*0600/, mode.toString(8));
  }
  for (const mode of [0o600, 0o400]) assert.equal(openai.checkAccess({}, { openaiKeyFile: keyFileWith(mode) } as any), null, mode.toString(8));
});

test("OpenAI-Container: Schlüssel nur als Name für -e, Wert nur in der Prozessumgebung; kein Claude-Zugang; Root ohne Capabilities außer SETUID/SETGID/KILL", () => {
  const openai = getProvider("openai");
  const cfg = { model: "opus", jobTimeoutMinutes: 90, openai: { models: ["m1", "m2"], defaultModel: "m1" }, openaiKeyFile: keyFileWith(0o600) } as any;
  const ce = openai.containerEnv(cfg, { provider: "openai", model: "m2" }, { CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" });
  assert.equal(ce.model, "m2");
  assert.deepEqual(ce.env, ["OPENAI_API_KEY"]);
  assert.deepEqual(ce.processEnv, { OPENAI_API_KEY: SYNTH_KEY }); // ohne Zeilenende
  assert.deepEqual(ce.args, ["--user", "0:0", "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL",
    "--security-opt", "no-new-privileges"]);
  assert.ok(!JSON.stringify([ce.args, ce.env]).includes(SYNTH_KEY));
  assert.equal(openai.containerEnv(cfg, { provider: "openai" }).model, "m1");
  // Zu offene Datei: kein Start mit dem Wert
  assert.throws(() => openai.containerEnv({ ...cfg, openaiKeyFile: keyFileWith(0o644) }, { provider: "openai" }), /zu offen/);
});

test("OpenAI: Abbruchmeldung des Jobs (openai.err) erreicht die Auswertung; kein Ergebnis heißt unbekannt", () => {
  const d = tmp();
  writeFileSync(join(d, "openai.err"), "Anbieter OpenAI ist in diesem Job-Image noch nicht angebunden.");
  const r = getProvider("openai").readResult(d);
  assert.match(r.errTail, /noch nicht angebunden/);
  assert.equal(r.usage, null);
  assert.equal(r.costUsd, null);
});

test("OpenAI: Ergebnis aus openai-result.json (Arbeiter-Format) im einheitlichen Format", () => {
  const d = tmp();
  writeFileSync(join(d, "openai-result.json"), JSON.stringify({
    isError: true, resultText: "Abbruch: Tokenbudget erschöpft", turns: 4, durationMs: 9000,
    usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: null, reasoningTokens: 200, totalTokens: 1500 },
    costUsd: null, reportedModel: "gpt-test-2026", errorKind: "other", errTail: "Abbruch: Tokenbudget erschöpft", stopReason: "token_budget",
  }));
  writeFileSync(join(d, "openai.err"), "stderr des Arbeiters");
  assert.deepEqual(getProvider("openai").readResult(d), {
    isError: true, resultText: "Abbruch: Tokenbudget erschöpft", turns: 4, durationMs: 9000, costUsd: null,
    usage: { inputTokens: 1200, cachedInputTokens: 1000, cacheWriteTokens: null, outputTokens: 300, reasoningTokens: 200, totalTokens: 1500 },
    reportedModel: "gpt-test-2026", errorKind: "other", errTail: "stderr des Arbeiters\nAbbruch: Tokenbudget erschöpft",
  });
});

test("OpenAI: kaputte Ergebnisdatei → unbekannt, Fehlerausgabe aus openai.err; unbekannte Fehlerart wird nicht übernommen", () => {
  const d = tmp();
  writeFileSync(join(d, "openai-result.json"), "{kaputt");
  writeFileSync(join(d, "openai.err"), "abgestürzt");
  const r = getProvider("openai").readResult(d);
  assert.deepEqual(r, { isError: false, resultText: null, turns: null, durationMs: null, usage: null, costUsd: null, reportedModel: null, errTail: "abgestürzt" });
  writeFileSync(join(d, "openai-result.json"), JSON.stringify({ isError: true, errorKind: "erfunden", costUsd: 5 }));
  const r2 = getProvider("openai").readResult(d);
  assert.equal(r2.errorKind, "other");
  assert.equal(r2.costUsd, null, "Die Responses API meldet keine Kosten; ein Betrag in der Datei wird nicht als Abrechnung übernommen");
});
