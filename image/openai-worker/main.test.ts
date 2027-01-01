// Tests für den eigenständig startbaren Arbeiter-Prozess (CLI) – gegen den lokalen Nachbau.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeApi, respond, functionCall, message, usage } from "./fake-api.ts";

// Diese CLI-Fälle prüfen den direkten Aufruf als normaler Benutzer.
// Node führt die Datei in einem eigenen Testprozess aus.
if (process.getuid?.() === 0) {
  process.setgroups!([]);
  process.setgid!(65534);
  process.setuid!(65534);
}

const MAIN = join(import.meta.dirname, "main.ts");
const KEY = "sk-proj-SYNTHETISCH-cli-000000000000";

function run(args: string[], stdin: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [MAIN, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c) => stdout += c);
    p.stderr.on("data", (c) => stderr += c);
    p.on("close", (code) => resolve({ code, stdout, stderr }));
    p.stdin.end(stdin);
  });
}

function setup() {
  const d = mkdtempSync(join(tmpdir(), "sf-oai-cli-"));
  const work = join(d, "repo");
  writeFileSync(join(d, "prompt.md"), "Lege notiz.txt an.");
  writeFileSync(join(d, "system.md"), "Systemanweisungen für den Test.");
  return { d, work };
}

test("CLI: Auftragstext, Anweisungen, Modell, Grenzen rein – Ergebnis im Anbietervertrag raus; Schlüssel per stdin", async () => {
  const { d } = setup();
  const work = mkdtempSync(join(tmpdir(), "sf-oai-cli-work-"));
  const api = await startFakeApi([
    respond([functionCall("write_file", { path: "notiz.txt", content: "hallo" }, "w")], { usage: usage(10, 5) }),
    respond([message("notiz angelegt")], { usage: usage(20, 5) }),
  ]);
  try {
    const r = await run([
      "--base-url", api.baseUrl, "--model", "gpt-cli", "--work-dir", work,
      "--prompt-file", join(d, "prompt.md"), "--instructions-file", join(d, "system.md"),
      "--result-file", join(d, "openai-result.json"), "--log-file", join(d, "openai.jsonl"),
      "--max-steps", "5", "--max-duration-s", "60", "--tool-timeout-s", "10", "--max-tool-output", "5000", "--max-tokens", "100000",
      "--key-stdin",
    ], KEY + "\n");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(work, "notiz.txt"), "utf8"), "hallo");
    const res = JSON.parse(readFileSync(join(d, "openai-result.json"), "utf8"));
    assert.equal(res.isError, false);
    assert.equal(res.resultText, "notiz angelegt");
    assert.equal(res.usage.totalTokens, 40);
    assert.equal(api.requests[0].body.model, "gpt-cli");
    assert.equal(api.requests[0].body.instructions, "Systemanweisungen für den Test.");
    assert.equal(api.requests[0].body.input[0].content, "Lege notiz.txt an.");
    assert.equal(api.requests[0].headers.authorization, `Bearer ${KEY}`);
    for (const s of [r.stdout, r.stderr, readFileSync(join(d, "openai.jsonl"), "utf8")]) assert.ok(!s.includes(KEY));
  } finally { await api.close(); }
});

test("CLI: Grenze erreicht → Exit-Code 1 und benannte Ursache in der Ergebnisdatei", async () => {
  const { d } = setup();
  const work = mkdtempSync(join(tmpdir(), "sf-oai-cli-work-"));
  const loop = () => respond([functionCall("list_files", { path: "." })]);
  const api = await startFakeApi([loop, loop, loop]);
  try {
    const r = await run(["--base-url", api.baseUrl, "--model", "m", "--work-dir", work, "--prompt-file", join(d, "prompt.md"),
      "--result-file", join(d, "r.json"), "--log-file", join(d, "r.jsonl"), "--max-steps", "2", "--key-stdin"], KEY);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(readFileSync(join(d, "r.json"), "utf8")).stopReason, "max_steps");
  } finally { await api.close(); }
});

test("CLI: ohne Schlüssel oder ohne Basis-URL im Testmodus kein Start", async () => {
  const { d } = setup();
  const work = mkdtempSync(join(tmpdir(), "sf-oai-cli-work-"));
  const api = await startFakeApi([respond([message("darf nicht kommen")])]);
  try {
    const noKey = await run(["--base-url", api.baseUrl, "--model", "m", "--work-dir", work, "--prompt-file", join(d, "prompt.md"),
      "--result-file", join(d, "a.json"), "--log-file", join(d, "a.jsonl"), "--key-stdin"], "\n");
    // Fehlender Schlüssel: kein API-Aufruf, aber eine Ergebnisdatei mit verständlicher Meldung für den Runner
    assert.equal(noKey.code, 1);
    assert.equal(api.calls, 0);
    const res = JSON.parse(readFileSync(join(d, "a.json"), "utf8"));
    assert.equal(res.errorKind, "access");
    assert.match(res.resultText, /Schlüssel fehlt/);
  } finally { await api.close(); }
  const noUrl = await run(["--model", "m", "--work-dir", work, "--prompt-file", join(d, "prompt.md"),
    "--result-file", join(d, "b.json"), "--log-file", join(d, "b.jsonl"), "--key-stdin"], KEY, { ...process.env, OPENAI_WORKER_TEST_MODE: "1" });
  assert.equal(noUrl.code, 2);
  assert.match(noUrl.stderr, /Basis-URL fehlt/);
  assert.equal(existsSync(join(d, "b.json")), false);
});

test("CLI: Schlüssel aus der Umgebung wird nicht verwendet", async () => {
  const { d } = setup();
  const work = mkdtempSync(join(tmpdir(), "sf-oai-cli-work-"));
  const r = await run(["--base-url", "http://127.0.0.1:9", "--model", "m", "--work-dir", work, "--prompt-file", join(d, "prompt.md"),
    "--result-file", join(d, "a.json")], "", { ...process.env, OPENAI_API_KEY: KEY });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--key-stdin/);
});

test("CLI: ohne ausdrückliche --work-dir/--result-file/--log-file kein Start (kein stilles Schreiben nach /work)", async () => {
  const { d } = setup();
  const work = mkdtempSync(join(tmpdir(), "sf-oai-cli-work-"));
  const base = ["--base-url", "http://127.0.0.1:9", "--model", "m", "--prompt-file", join(d, "prompt.md"), "--key-stdin"];
  const all: Record<string, string> = { "--work-dir": work, "--result-file": join(d, "x.json"), "--log-file": join(d, "x.jsonl") };
  for (const missing of Object.keys(all)) {
    const args = [...base];
    for (const [k, v] of Object.entries(all)) if (k !== missing) args.push(k, v);
    const r = await run(args, KEY);
    assert.equal(r.code, 2, missing);
    assert.match(r.stderr, new RegExp(`${missing} fehlt`));
  }
  assert.equal(existsSync(join(d, "x.json")), false);
});
