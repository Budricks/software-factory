// Zugangstrennung im OpenAI-Arbeiter (#9): Der Schlüssel erreicht nur den API-Aufruf – nie Werkzeuge, Modellkontext,
// Verlauf, Ergebnis oder Fehlertexte. Ausführen: node --test image/openai-worker/
//
// Ohne root prüfbar: Umgebungsfilter, zweite Schwärzungslinie, Dateizugriffe über die Rechte-Naht (asUser).
// Nur mit root prüfbar (sonst übersprungen): echte UID-Trennung über setpriv. Im Image: image/zugangstrennung-pruefen.sh

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeApi, respond, functionCall, message, type FakeApi } from "./fake-api.ts";
import { runWorker } from "./worker.ts";

const KEY = "sk-proj-SYNTHETISCH-access-" + Math.random().toString(36).slice(2) + "0000";

/** Shell-Zeilen, die NEEDLE auf den Schlüssel setzen, ohne dass er am Stück in der Kommandozeile steht. */
const needleScript = (key: string) => {
  const h = Math.floor(key.length / 2);
  return `A='${key.slice(0, h)}'; B='${key.slice(h)}'; NEEDLE="$A$B"`;
};

const outputsOf = (body: any): Record<string, string> =>
  Object.fromEntries(body.input.filter((i: any) => i.type === "function_call_output").map((i: any) => [i.call_id, i.output]));
const workDir = () => mkdtempSync(join(tmpdir(), "sf-oai-access-"));

/** Alles, was der Arbeiter nach außen gibt: Anfragen an das Modell (ohne Authorization-Header), Verlauf, Ergebnis. */
const everythingSeen = (api: FakeApi, ...files: string[]) =>
  [...api.requests.map((r) => r.rawBody), ...files.filter(existsSync).map((f) => readFileSync(f, "utf8"))].join("\n");

test("Zweite Linie: ein irgendwie durchgesickerter Schlüssel wird aus Werkzeugergebnissen, Verlauf und Ergebnis entfernt", async () => {
  const work = workDir();
  writeFileSync(join(work, "leck.txt"), `geleakt: ${KEY}\n`); // als hätte ihn jemand ins Repo geschrieben
  const out = workDir();
  const api = await startFakeApi([
    respond([functionCall("read_file", { path: "leck.txt" }, "r"), functionCall("run_command", { command: "cat leck.txt >&2" }, "c")]),
    respond([message(`Ich habe ${KEY} gefunden`)]),
  ]);
  try {
    const r = await runWorker({ baseUrl: api.baseUrl, apiKey: KEY, model: "m", instructions: "", prompt: "p", workDir: work,
      logFile: join(out, "openai.jsonl"), resultFile: join(out, "openai-result.json") });
    const o = outputsOf(api.requests[1].body);
    assert.match(o.r, /geleakt: \[Schlüssel entfernt\]/);
    assert.match(o.c, /geleakt: \[Schlüssel entfernt\]/);
    assert.equal(r.resultText, "Ich habe [Schlüssel entfernt] gefunden");
    assert.ok(!everythingSeen(api, join(out, "openai.jsonl"), join(out, "openai-result.json")).includes(KEY));
  } finally { await api.close(); }
});

test("Zweite Linie: API-Fehlertext mit Schlüssel landet geschwärzt in Ergebnis, errTail und Verlauf", async () => {
  const work = workDir();
  const out = workDir();
  const api = await startFakeApi([{ status: 401, body: { error: { message: `Incorrect API key provided: ${KEY}.` } } }]);
  try {
    const r = await runWorker({ baseUrl: api.baseUrl, apiKey: KEY, model: "m", instructions: "", prompt: "p", workDir: work,
      logFile: join(out, "openai.jsonl"), resultFile: join(out, "openai-result.json") });
    assert.equal(r.isError, true);
    assert.match(r.errTail, /Incorrect API key provided: \[Schlüssel entfernt\]/);
    for (const f of ["openai.jsonl", "openai-result.json"]) assert.ok(!readFileSync(join(out, f), "utf8").includes(KEY), f);
  } finally { await api.close(); }
});

test("Dateiwerkzeuge und Schreiben von Verlauf/Ergebnis laufen über die Rechte-Naht (asUser), Befehle nicht", async () => {
  const work = workDir();
  const out = workDir();
  const inside: string[] = [];
  let depth = 0;
  // Merkt sich, welche Dateien innerhalb von asUser entstanden sind
  const asUser = <T>(fn: () => T): T => {
    const before = new Set(["notiz.txt", "neu/b.txt"].filter((f) => existsSync(join(work, f))));
    const logBefore = existsSync(join(out, "openai.jsonl")) ? readFileSync(join(out, "openai.jsonl"), "utf8").length : 0;
    depth++;
    try { return fn(); } finally {
      depth--;
      for (const f of ["notiz.txt", "neu/b.txt"]) if (!before.has(f) && existsSync(join(work, f))) inside.push(f);
      if (existsSync(join(out, "openai.jsonl")) && readFileSync(join(out, "openai.jsonl"), "utf8").length > logBefore) inside.push("log");
      if (existsSync(join(out, "openai-result.json")) && !inside.includes("result")) inside.push("result");
    }
  };
  const seenDepth: number[] = [];
  const api = await startFakeApi([
    respond([functionCall("write_file", { path: "notiz.txt", content: "a" }, "w"), functionCall("write_file", { path: "neu/b.txt", content: "b" }, "w2"),
      functionCall("run_command", { command: "true" }, "x")]),
    respond([message("fertig")]),
  ]);
  try {
    await runWorker({ baseUrl: api.baseUrl, apiKey: KEY, model: "m", instructions: "", prompt: "p", workDir: work, asUser,
      logFile: join(out, "openai.jsonl"), resultFile: join(out, "openai-result.json"),
      exec: async () => { seenDepth.push(depth); return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false }; } });
    assert.ok(inside.includes("notiz.txt") && inside.includes("neu/b.txt"), JSON.stringify(inside));
    assert.ok(inside.includes("log") && inside.includes("result"), JSON.stringify(inside));
    assert.deepEqual(seenDepth, [0], "Befehle starten außerhalb von asUser (der Wrapper braucht root zum Wechseln)");
  } finally { await api.close(); }
});

// ---------- Echte UID-Trennung (nur als root, z. B. im Job-Image) ----------

/** Kopfzeile und nicht leere Zeilen des stdout-Abschnitts eines run_command-Ergebnisses (Format: tools.ts). */
function stdoutLines(out: string): { exit: string; lines: string[] } {
  const m = out.match(/^(.*)\n--- stdout ---\n([\s\S]*?)\n--- stderr ---\n/);
  return { exit: m?.[1] ?? out.split("\n")[0], lines: (m?.[2] ?? "").split("\n").filter((l) => l.trim() !== "") };
}

test("Auswertung der UID-Probe: Leerzeile vor stderr stört nicht, Treffer, Dateien und Fehlercodes fallen auf", () => {
  const fmt = (stdout: string, head = "exit_code: 0") => `${head}\n--- stdout ---\n${stdout}\n--- stderr ---\n`;
  assert.deepEqual(stdoutLines(fmt("pwuser\n0\n")), { exit: "exit_code: 0", lines: ["pwuser", "0"] });
  assert.deepEqual(stdoutLines(fmt("pwuser\n0")), { exit: "exit_code: 0", lines: ["pwuser", "0"] });
  assert.notDeepEqual(stdoutLines(fmt("pwuser\n2\n")).lines, ["pwuser", "0"]);
  assert.notDeepEqual(stdoutLines(fmt("pwuser\n0\n/work/x/geleakt.txt\n")).lines, ["pwuser", "0"]);
  assert.notDeepEqual(stdoutLines(fmt("root\n0\n")).lines, ["pwuser", "0"]);
  assert.equal(stdoutLines(fmt("pwuser\n0\n", "exit_code: 1")).exit, "exit_code: 1");
});

const isRoot = process.getuid?.() === 0;
const dropUser = (() => {
  for (const u of ["pwuser", "nobody"]) { try { execFileSync("id", ["-u", u], { stdio: "pipe" }); return u; } catch {} }
  return null;
})();
const hasSetpriv = (() => { try { execFileSync("setpriv", ["--version"], { stdio: "pipe" }); return true; } catch { return false; } })();

test("Als root: Werkzeuge laufen als anderer Nutzer und können weder Umgebung, /proc noch Speicher des Arbeiters lesen",
  { skip: !isRoot || !dropUser || !hasSetpriv ? "nur als root mit setpriv (im Image: image/zugangstrennung-pruefen.sh)" : false },
  async () => {
    const u = dropUser!;
    const d = mkdtempSync(join(tmpdir(), "sf-oai-root-"));
    chmodSync(d, 0o777); // root ohne CAP_DAC_OVERRIDE/CHOWN: der Werkzeugnutzer muss hier schreiben dürfen
    writeFileSync(join(d, "prompt.md"), "p");
    const scan = `${needleScript(KEY)}; id -un; for f in /proc/[0-9]*/environ /proc/[0-9]*/cmdline; do cat "$f" 2>/dev/null; done | grep -c -a -F -f <(printf "%s\n" "$NEEDLE");
      grep -rlF -f <(printf "%s\n" "$NEEDLE") "$PWD" 2>/dev/null; for p in /proc/[0-9]*; do [ "$(stat -c %u $p)" = 0 ] && ( exec 3<"$p/mem" ) 2>/dev/null && echo "MEM_LESBAR $p"; done; true`;
    const api = await startFakeApi([respond([functionCall("run_command", { command: scan }, "s")]), respond([message("fertig")])]);
    try {
      const wrapper = JSON.stringify(["setpriv", `--reuid=${u}`, `--regid=${u}`, "--init-groups", "--inh-caps=-all", "--no-new-privs", "--"]);
      const p = spawn(process.execPath, [join(import.meta.dirname, "main.ts"), "--base-url", api.baseUrl, "--model", "m",
        "--work-dir", d, "--prompt-file", join(d, "prompt.md"), "--result-file", join(d, "r.json"), "--log-file", join(d, "l.jsonl"),
        "--tool-wrapper", wrapper, "--file-user", u, "--key-stdin"],
        { env: { PATH: process.env.PATH, OPENAI_WORKER_TEST_MODE: "1" }, stdio: ["pipe", "inherit", "inherit"] });
      p.stdin.end(KEY + "\n");
      const code = await new Promise((r) => p.on("close", r));
      assert.equal(code, 0);
      const out = outputsOf(api.requests[1].body).s;
      // Erwartet im stdout-Abschnitt genau: Nutzername, 0 Treffer, keine Datei (das Werkzeugformat hängt eine Leerzeile an)
      assert.deepEqual(stdoutLines(out), { exit: "exit_code: 0", lines: [u, "0"] }, out);
      assert.doesNotMatch(out, /MEM_LESBAR/);
    } finally { await api.close(); }
  });
