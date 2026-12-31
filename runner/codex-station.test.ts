// Prüfstation (#172) an ihrer eigenen Schnittstelle: Ende des Runners. Der Ablauf im Durchlauf steht in main.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexStateFile, hasCodexPass, readCodexState } from "./codex-station.ts";

for (const signal of ["SIGTERM", "SIGINT"] as const) test(`${signal} beendet erst die laufende Prüfung und dann den Runner mit demselben Signal`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-station-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (name: string) => join(dir, name), sha = "a".repeat(40);
  mkdirSync(at("berichte"));
  writeFileSync(at("runner.mjs"), `import { writeFileSync } from "node:fs";
import { noteRunEnd, setCodexRunner, startDueReview } from ${JSON.stringify(join(import.meta.dirname, "codex-station.ts"))};
let end; const done = new Promise((r) => { end = r; });
setCodexRunner({ stopOrphans: async () => true, cleanup: async () => [], start: () => ({ done, result: () => null,
  abort: () => setTimeout(() => { writeFileSync(${JSON.stringify(at("beendet"))}, ""); end({}); }, 200) }) });
const dataDir = ${JSON.stringify(dir)}, card = { repo: "a/b", issue: 7 };
const before = process.listenerCount("SIGTERM");
noteRunEnd({ dataDir, ...card, runId: "r1", accepted: true, reviewed: true, head: "${sha}" });
const ok = await startDueReview({ dataDir, config: { reportDir: ${JSON.stringify(at("berichte"))}, account: "x", codexBin: "/x", workRoot: "/y" },
  pull: async () => ({ number: 1, state: "open", sha: "${sha}", base: "main", head: "factory/7", body: "" }), ref: async () => "${sha}",
  comment: async () => {}, secrets: async () => [], gitAuth: { args: [], env: {} }, record: () => {}, log: () => {} }, { ...card, title: "T", body: "B" });
writeFileSync(${JSON.stringify(at("bereit"))}, JSON.stringify([before, ok]));
setInterval(() => {}, 1000);`);
  const child = spawn(process.execPath, ["--experimental-strip-types", at("runner.mjs")], { stdio: "ignore" });
  t.after(() => { child.kill("SIGKILL"); });
  const ended = new Promise((r) => child.on("exit", (_code, sig) => r(sig)));
  for (let i = 0; i < 200 && !existsSync(at("bereit")); i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(JSON.parse(readFileSync(at("bereit"), "utf8")), [0, true], "ohne laufende Prüfung kein eigener Umgang mit Signalen");
  child.kill(signal);
  assert.equal(await ended, signal);
  assert.ok(existsSync(at("beendet")), "Codex war vor dem Runner beendet");
  // Der nächste Runner erkennt die abgebrochene Prüfung am Zustand
  assert.equal(readCodexState(codexStateFile(dir, "a/b", 7))?.running?.head, sha);
  assert.equal(hasCodexPass(dir, "a/b", 7, 1, sha), false);
});

import { fakeCodex } from "./fixtures/codex-fake.ts";
import { noteRunEnd, startDueReview, type StationIo } from "./codex-station.ts";

test("Projektwechsel: dieselbe PR-Nummer und derselbe Kopf haben getrennte Vorberichte und Runden", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sf-reports-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeCodex(t);
  const sha = "a".repeat(40);
  const start = async (repo: string) => {
    const dataDir = join(dir, repo.replace("/", "-"));
    const io: StationIo = {
      dataDir, config: { reportDir: dir, account: "test", codexBin: dir, workRoot: dir },
      pull: async () => ({ number: 178, state: "open", sha, base: "main", head: "factory/7", body: "" }),
      ref: async () => sha, comment: async () => {}, secrets: async () => [], gitAuth: { args: [], env: {} },
      record: () => {}, log: () => {},
    };
    const card = { repo, issue: 7 };
    noteRunEnd({ dataDir, ...card, runId: "test", accepted: true, reviewed: true, head: sha });
    assert.ok(await startDueReview(io, { ...card, title: "Test", body: "" }));
    const { input } = fake.last();
    fake.last().end("FAIL", repo);
    fake.crash();
    return input;
  };
  const a = await start("a/b"), b = await start("c/d");
  assert.notEqual(a.reportDir, b.reportDir);
  assert.deepEqual([a.round, b.round], [1, 1]);
  assert.doesNotMatch(readFileSync(join(b.reportDir, "codex-pr178-r1.txt"), "utf8"), /a\/b/);
});
