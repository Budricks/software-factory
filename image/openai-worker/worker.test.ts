// Tests für den OpenAI-Arbeiter – ausschließlich gegen den lokalen Nachbau (fake-api.ts).
// Ausführen: node --test image/openai-worker/

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { startFakeApi, respond, functionCall, message, usage, type ScriptStep } from "./fake-api.ts";
import { runWorker, type WorkerOptions } from "./worker.ts";

const KEY = "sk-test-SYNTHETISCH-0000000000000000";

function tempRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "sf-oai-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: d, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "Test");
  writeFileSync(join(d, "greet.js"), 'module.exports = () => "hallo";\n');
  writeFileSync(join(d, "greet.test.js"),
    'const g = require("./greet.js");\nif (g() !== "hallo welt") { console.error("FAIL: " + g()); process.exit(1); }\nconsole.log("ok");\n');
  git("add", ".");
  git("commit", "-qm", "init");
  return d;
}

async function withApi<T>(script: ScriptStep[], fn: (api: Awaited<ReturnType<typeof startFakeApi>>, work: string) => Promise<T>) {
  const api = await startFakeApi(script);
  try { return await fn(api, tempRepo()); } finally { await api.close(); }
}

const base = (api: { baseUrl: string }, workDir: string, extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
  baseUrl: api.baseUrl, apiKey: KEY, model: "gpt-test", instructions: "Du bist ein Test-Arbeiter.",
  prompt: "Ändere greet.js so, dass der Test grün ist.", workDir, ...extra,
});

/** Werkzeugergebnisse (function_call_output) einer aufgezeichneten Anfrage nach call_id. */
const outputsOf = (body: any): Record<string, string> =>
  Object.fromEntries(body.input.filter((i: any) => i.type === "function_call_output").map((i: any) => [i.call_id, i.output]));

// ---------- Werkzeugschleife ----------

test("mehrstufig: liest, ändert, testet und antwortet abschließend", async () => {
  await withApi([
    respond([functionCall("read_file", { path: "greet.js" }, "c1")], { usage: usage(100, 10) }),
    respond([functionCall("write_file", { path: "greet.js", content: 'module.exports = () => "hallo welt";\n' }, "c2")], { usage: usage(120, 30, { cached: 50 }) }),
    respond([functionCall("run_command", { command: "node greet.test.js" }, "c3")], { usage: usage(150, 10, { reasoning: 4 }) }),
    respond([message("Fertig: greet.js angepasst, Test grün.")], { usage: usage(160, 12), model: "gpt-test-2026-05-01" }),
  ], async (api, work) => {
    const r = await runWorker(base(api, work));
    assert.equal(r.isError, false, JSON.stringify(r));
    assert.equal(r.resultText, "Fertig: greet.js angepasst, Test grün.");
    assert.equal(r.turns, 4);
    assert.equal(r.reportedModel, "gpt-test-2026-05-01");
    assert.equal(r.costUsd, null);
    assert.deepEqual(r.usage, { inputTokens: 530, outputTokens: 62, cacheReadTokens: 50, cacheWriteTokens: null, reasoningTokens: 4, totalTokens: 592 });
    assert.equal(r.stopReason, "completed");
    assert.equal(r.errTail, "");
    assert.equal(api.calls, 4);
    // Ergebnis im Repo nachweisbar
    assert.equal(readFileSync(join(work, "greet.js"), "utf8"), 'module.exports = () => "hallo welt";\n');
    execFileSync("node", ["greet.test.js"], { cwd: work });
    // Anfragen: Modell, Anweisungen, Werkzeuge, Schlüssel nur im Header
    const first = api.requests[0];
    assert.equal(first.headers.authorization, `Bearer ${KEY}`);
    assert.equal(first.body.model, "gpt-test");
    assert.equal(first.body.instructions, "Du bist ein Test-Arbeiter.");
    assert.equal(first.body.store, false);
    assert.deepEqual(first.body.tools.map((t: any) => t.name).sort(), ["edit_file", "list_files", "read_file", "run_command", "write_file"]);
    assert.ok(!first.rawBody.includes(KEY));
    assert.match(outputsOf(api.requests[1].body).c1, /hallo/);
    assert.match(outputsOf(api.requests[3].body).c3, /exit_code: 0[\s\S]*ok/);
    // Eingabeliste wird fortgeführt: der eigene function_call steht vor seinem Ergebnis
    const inp = api.requests[3].body.input;
    const callIdx = inp.findIndex((i: any) => i.type === "function_call" && i.call_id === "c3");
    const outIdx = inp.findIndex((i: any) => i.type === "function_call_output" && i.call_id === "c3");
    assert.ok(callIdx >= 0 && outIdx > callIdx);
  });
});

test("mehrere parallele call_ids werden ihren Ergebnissen korrekt zugeordnet", async () => {
  await withApi([
    respond([
      functionCall("read_file", { path: "greet.js" }, "call_A"),
      functionCall("run_command", { command: "echo zwei" }, "call_B"),
      functionCall("list_files", { path: "." }, "call_C"),
    ]),
    respond([message("ok")]),
  ], async (api, work) => {
    const r = await runWorker(base(api, work));
    assert.equal(r.isError, false);
    const outs = outputsOf(api.requests[1].body);
    assert.deepEqual(Object.keys(outs).sort(), ["call_A", "call_B", "call_C"]);
    assert.match(outs.call_A, /module\.exports/);
    assert.match(outs.call_B, /exit_code: 0[\s\S]*zwei/);
    assert.match(outs.call_C, /greet\.test\.js/);
    assert.doesNotMatch(outs.call_C, /zwei|module\.exports/);
  });
});

test("Werkzeugfehler gehen an das Modell zurück, statt die Schleife abzubrechen", async () => {
  await withApi([
    respond([
      functionCall("delete_everything", {}, "u1"),
      functionCall("read_file", "{kein json", "u2"),
      functionCall("read_file", { pfad: "greet.js" }, "u3"),
      functionCall("run_command", { command: "echo kaputt >&2; exit 3" }, "u4"),
      functionCall("read_file", { path: "gibt-es-nicht.txt" }, "u5"),
      functionCall("edit_file", { path: "greet.js", old_string: "nicht vorhanden", new_string: "x" }, "u6"),
    ]),
    respond([message("Fehler gesehen")]),
  ], async (api, work) => {
    const r = await runWorker(base(api, work));
    assert.equal(r.isError, false);
    assert.equal(r.resultText, "Fehler gesehen");
    const o = outputsOf(api.requests[1].body);
    assert.match(o.u1, /unbekanntes Werkzeug 'delete_everything'/);
    assert.match(o.u2, /kein gültiges JSON/);
    assert.match(o.u3, /Argument 'path' fehlt/);
    assert.match(o.u4, /exit_code: 3[\s\S]*kaputt/);
    assert.match(o.u5, /keine Datei/);
    assert.match(o.u6, /0-mal/);
  });
});

test("edit_file ersetzt genau ein Vorkommen", async () => {
  await withApi([
    respond([functionCall("edit_file", { path: "greet.js", old_string: '"hallo"', new_string: '"hallo welt"' }, "e1")]),
    respond([message("ok")]),
  ], async (api, work) => {
    await runWorker(base(api, work));
    assert.equal(readFileSync(join(work, "greet.js"), "utf8"), 'module.exports = () => "hallo welt";\n');
  });
});

test("Werkzeugpfade außerhalb des Arbeitsbereichs werden abgelehnt", async () => {
  const outside = mkdtempSync(join(tmpdir(), "sf-oai-aussen-"));
  writeFileSync(join(outside, "geheim.txt"), "GEHEIM");
  await withApi([
    respond([
      functionCall("read_file", { path: "../" + basename(outside) + "/geheim.txt" }, "p1"),
      functionCall("read_file", { path: join(outside, "geheim.txt") }, "p2"),
      functionCall("write_file", { path: "../ausbruch.txt", content: "x" }, "p3"),
      functionCall("read_file", { path: "link/geheim.txt" }, "p4"),
      functionCall("write_file", { path: "link/neu.txt", content: "x" }, "p5"),
      functionCall("list_files", { path: "/" }, "p6"),
      functionCall("read_file", { path: "/etc/passwd" }, "p7"),
    ]),
    respond([message("ok")]),
  ], async (api, work) => {
    symlinkSync(outside, join(work, "link"));
    const r = await runWorker(base(api, work));
    assert.equal(r.isError, false);
    const o = outputsOf(api.requests[1].body);
    for (const k of ["p1", "p2", "p3", "p4", "p5", "p6", "p7"]) {
      assert.match(o[k], /außerhalb des Arbeitsbereichs abgelehnt/, k);
      assert.doesNotMatch(o[k], /GEHEIM|root:/, k);
    }
    assert.equal(existsSync(join(outside, "neu.txt")), false);
    assert.equal(existsSync(join(work, "..", "ausbruch.txt")), false);
  });
});

// ---------- Grenzen ----------

test("Werkzeugausgabe wird auf maxToolOutputChars gekürzt, mit Hinweis", async () => {
  await withApi([
    respond([functionCall("run_command", { command: "head -c 50000 /dev/zero | tr '\\0' a" }, "big")]),
    respond([message("ok")]),
  ], async (api, work) => {
    const r = await runWorker(base(api, work, { limits: { maxToolOutputChars: 1000 } }));
    assert.equal(r.isError, false);
    const out = outputsOf(api.requests[1].body).big;
    assert.ok(out.length <= 1000, `Länge ${out.length}`);
    assert.match(out, /Ausgabe gekürzt/);
    assert.match(out, /^exit_code: 0/);
    assert.match(out, /aaaa/);
  });
});

test("Schrittgrenze beendet den Lauf mit Ursache max_steps", async () => {
  const loop = () => respond([functionCall("list_files", { path: "." })]);
  await withApi([loop, loop, loop, loop, loop], async (api, work) => {
    const r = await runWorker(base(api, work, { limits: { maxSteps: 3 } }));
    assert.equal(r.isError, true);
    assert.equal(r.stopReason, "max_steps");
    assert.equal(r.errorKind, "other");
    assert.match(r.resultText, /Schrittgrenze/);
    assert.equal(api.calls, 3);
    assert.equal(r.turns, 3);
  });
});

test("Tokenbudget beendet den Lauf mit Ursache token_budget", async () => {
  const step = () => respond([functionCall("list_files", { path: "." })], { usage: usage(400, 100) });
  await withApi([step, step, step, step], async (api, work) => {
    const r = await runWorker(base(api, work, { limits: { maxTotalTokens: 1200 } }));
    assert.equal(r.isError, true);
    assert.equal(r.stopReason, "token_budget");
    assert.equal(r.errorKind, "other");
    assert.equal(api.calls, 3);
    assert.equal(r.usage?.totalTokens, 1500);
  });
});

test("Gesamtlaufzeit beendet einen hängenden API-Aufruf mit Ursache timeout", async () => {
  await withApi([{ delayMs: 3000, body: respond([message("zu spät")]) }], async (api, work) => {
    const t0 = Date.now();
    const r = await runWorker(base(api, work, { limits: { maxDurationMs: 300 } }));
    assert.equal(r.isError, true);
    assert.equal(r.stopReason, "timeout");
    assert.equal(r.errorKind, "timeout");
    assert.ok(Date.now() - t0 < 2000);
  });
});

test("Gesamtlaufzeit greift auch während eines Werkzeugs", async () => {
  await withApi([respond([functionCall("run_command", { command: "sleep 5" }, "s")]), respond([message("nie")])], async (api, work) => {
    const t0 = Date.now();
    const r = await runWorker(base(api, work, { limits: { maxDurationMs: 400 } }));
    assert.equal(r.stopReason, "timeout");
    assert.equal(r.errorKind, "timeout");
    assert.equal(api.calls, 1);
    assert.ok(Date.now() - t0 < 3000);
  });
});

test("Zeit pro Werkzeug: Befehl wird abgebrochen und das dem Modell gemeldet", async () => {
  await withApi([respond([functionCall("run_command", { command: "sleep 5; echo nie" }, "s")]), respond([message("weiter")])], async (api, work) => {
    const t0 = Date.now();
    const r = await runWorker(base(api, work, { limits: { toolTimeoutMs: 200 } }));
    assert.equal(r.isError, false);
    assert.ok(Date.now() - t0 < 3000);
    const out = outputsOf(api.requests[1].body).s;
    assert.match(out, /ZEITLIMIT/);
    assert.doesNotMatch(out, /nie/);
  });
});

// ---------- Verbrauch, Ergebnisdatei, Verlauf ----------

test("fehlender Verbrauch eines Aufrufs: bekannte Summen bleiben, als unvollständig gekennzeichnet; ganz ohne Angabe null, nie 0", async () => {
  await withApi([respond([functionCall("list_files", { path: "." })], { usage: null }), respond([message("ok")], { usage: usage(30, 4) })], async (api, work) => {
    const r = await runWorker(base(api, work));
    assert.equal(r.usage?.inputTokens, 30);
    assert.equal(r.usage?.totalTokens, 34);
    assert.equal(r.usageComplete, false);
    assert.deepEqual([r.usageParts, r.usageUnknownParts], [2, 1]);
    assert.equal(r.costUsd, null);
  });
  await withApi([respond([functionCall("list_files", { path: "." })], { usage: null }), respond([message("ok")], { usage: null })], async (api, work) => {
    const r = await runWorker(base(api, work));
    assert.equal(r.usage, null);
    assert.equal(r.usageComplete, false);
  });
  await withApi([respond([message("ok")], { usage: usage(1, 1) })], async (api, work) => {
    assert.equal((await runWorker(base(api, work))).usageComplete, true);
  });
});

test("fehlende Cache-/Reasoning-Angabe in einem Aufruf bleibt unbekannt (null), nicht 0", async () => {
  const bare = { input_tokens: 50, output_tokens: 5, total_tokens: 55 };
  await withApi([respond([functionCall("list_files", { path: "." })], { usage: usage(100, 10, { cached: 20, reasoning: 3 }) }),
    respond([message("ok")], { usage: bare as any })], async (api, work) => {
    const r = await runWorker(base(api, work));
    assert.deepEqual(r.usage, { inputTokens: 150, outputTokens: 15, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 165 });
  });
});

test("unvollständige Antwort endet mit Ursache incomplete", async () => {
  await withApi([respond([message("halb")], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })], async (api, work) => {
    const r = await runWorker(base(api, work));
    assert.equal(r.stopReason, "incomplete");
    assert.match(r.resultText, /max_output_tokens/);
  });
});

test("Ergebnisdatei im Anbietervertrag und Verlauf ohne Schlüssel", async () => {
  await withApi([respond([functionCall("run_command", { command: "echo hi" })]), respond([message("fertig")])], async (api, work) => {
    const out = mkdtempSync(join(tmpdir(), "sf-oai-out-"));
    const r = await runWorker(base(api, work, { resultFile: join(out, "openai-result.json"), logFile: join(out, "openai.jsonl") }));
    const file = JSON.parse(readFileSync(join(out, "openai-result.json"), "utf8"));
    assert.deepEqual(file, JSON.parse(JSON.stringify(r)));
    for (const k of ["isError", "resultText", "turns", "durationMs", "usage", "costUsd", "reportedModel", "errTail", "stopReason"]) assert.ok(k in file, k);
    const log = readFileSync(join(out, "openai.jsonl"), "utf8");
    assert.ok(log.trim().split("\n").every((l) => JSON.parse(l)));
    assert.match(log, /"type":"tool"/);
    assert.ok(!log.includes(KEY));
    assert.ok(!JSON.stringify(file).includes(KEY));
  });
});

// ---------- Ausführungsschicht und Zugangsgrenzen ----------

test("Werkzeuge laufen mit expliziter Umgebung ohne Schlüssel und hinter dem Wrapper-Präfix", async () => {
  process.env.OPENAI_API_KEY = KEY;
  try {
    await withApi([respond([functionCall("run_command", { command: "env; echo WRAP=$WRAPPED" }, "e")]), respond([message("ok")])], async (api, work) => {
      await runWorker(base(api, work, { wrapperPrefix: ["env", "WRAPPED=ja"] }));
      const out = outputsOf(api.requests[1].body).e;
      assert.match(out, /WRAP=ja/);
      assert.ok(!out.includes(KEY));
      assert.doesNotMatch(out, /OPENAI_API_KEY/);
    });
  } finally { delete process.env.OPENAI_API_KEY; }
});

test("Ausführungsschicht ist injizierbar", async () => {
  const seen: any[] = [];
  await withApi([respond([functionCall("run_command", { command: "make test" }, "x")]), respond([message("ok")])], async (api, work) => {
    await runWorker(base(api, work, {
      toolEnv: { PATH: "/bin" },
      exec: async (spec) => { seen.push(spec); return { exitCode: 0, signal: null, stdout: "gefälscht", stderr: "", timedOut: false }; },
    }));
    assert.deepEqual(seen[0].argv, ["bash", "-c", "make test"]);
    assert.deepEqual(seen[0].env, { PATH: "/bin" });
    assert.match(outputsOf(api.requests[1].body).x, /gefälscht/);
  });
});

test("Testmodus: ohne oder mit nicht-lokaler Basis-URL wird kein Aufruf gemacht", async () => {
  const work = tempRepo();
  const o = { apiKey: KEY, model: "m", instructions: "", prompt: "p", workDir: work };
  await assert.rejects(runWorker(o), /Basis-URL fehlt/);
  await assert.rejects(runWorker({ ...o, baseUrl: "https://api.openai.com" }), /muss lokal sein/);
});
