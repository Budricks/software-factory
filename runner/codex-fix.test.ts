// Änderungswunsch mit Codex-Befunden (#173) an seiner eigenen Schnittstelle. Der Ablauf im Durchlauf steht in main.test.ts.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixPrompt, readFindings } from "./codex-fix.ts";
import { codexStateFile, CodexStateError, planFix, readCodexState, writeCodexState, type CodexState } from "./codex-station.ts";

const head = "a".repeat(40);
const judged = (): CodexState => ({ version: 1, rounds: { "107": 2 }, handled: [], notices: [],
  verdict: { pr: 107, head, round: 2, outcome: "unklar", report: "codex-pr107-r2.txt", runId: "codex-1", at: "2026-12-31T00:00:00Z" } });
const folder = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-fix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("planFix merkt das letzte Urteil samt Begleittext vor, der Zustand übersteht Schreiben und Lesen", (t) => {
  const file = codexStateFile(folder(t), "a/b", 7), s = judged();
  planFix(s, "Nur Fall 1 beheben");
  writeCodexState(file, s);
  assert.deepEqual(readCodexState(file)?.fix, { runId: "codex-1", pr: 107, head, round: 2, note: "Nur Fall 1 beheben" });
  const prompt = fixPrompt(s.fix!, "Fall 1");
  assert.ok(prompt.indexOf("Nur Fall 1 beheben") < prompt.indexOf("DATEN-ANFANG"), "Begleittext ist Anweisung, kein Befund");
  assert.throws(() => planFix({ ...judged(), verdict: undefined }), CodexStateError);
});

test("Ungültiger Änderungswunsch macht den Zustand ungültig", (t) => {
  const file = codexStateFile(folder(t), "a/b", 7), s = judged();
  planFix(s);
  for (const bad of [{ head: "kurz" }, { round: 0 }, { runId: "" }, { pr: "107" }, { note: 5 }, { startedAt: 1 }]) {
    assert.throws(() => writeCodexState(file, { ...s, fix: { ...s.fix!, ...bad } as CodexState["fix"] }), CodexStateError, JSON.stringify(bad));
  }
});

test("readFindings nimmt den Bericht mit passendem Kopf und lehnt zu große und nicht als UTF-8 lesbare ab", (t) => {
  const wrong = folder(t), right = folder(t), f = { pr: 107, head, round: 1 }, name = "codex-pr107-r1.txt";
  writeFileSync(join(wrong, name), `Kopf: ${"b".repeat(40)}\nfremd`);
  writeFileSync(join(right, name), `Kopf: ${head}\nBefund geheimer-wert-123`);
  assert.equal(readFindings([wrong, right], f, ["geheimer-wert-123"]), `Kopf: ${head}\nBefund [Zugangsdaten entfernt]`);
  writeFileSync(join(right, name), `Kopf: ${head}\n${"x".repeat(600_000)}`);
  assert.equal(readFindings([right], f, []), null);
  writeFileSync(join(right, name), Buffer.concat([Buffer.from(`Kopf: ${head}\n`), Buffer.from([0xff, 0xfe])]));
  assert.equal(readFindings([right], f, []), null);
});
