// Codex-Prüfung eines PR-Kopfs (#170) von Anfang bis Ende mit einer Codex-Attrappe: kein echter Codex-Aufruf, kein Netz.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertLocked } from "./fixtures/codex-lock-check.ts";
import { startCodexReview, type CodexReviewInput } from "./codex-review.ts";

const HEAD = "a".repeat(40), BASE = "b".repeat(40);
const USAGE = { input_tokens: 24763, cached_input_tokens: 24448, cache_write_input_tokens: 0, output_tokens: 122, reasoning_output_tokens: 40 };

// Zeilen wie `codex exec --json` sie schreibt (codex-rs/exec/src/exec_events.rs)
const started = { type: "turn.started" };
const message = (text: string, extra = {}) => ({ type: "item.completed", item: { id: "item_1", type: "agent_message", text, ...extra } });
const command = (output: string) => ({
  type: "item.completed", item: { id: "item_0", type: "command_execution", command: "cat x", aggregated_output: output, exit_code: 0, status: "completed" },
});
const completed = (usage: unknown = USAGE) => ({ type: "turn.completed", usage });
const lines = (...events: unknown[]) => [{ type: "thread.started", thread_id: "t" }, ...events].map((e) => JSON.stringify(e) + "\n").join("");
const answer = (text: string) => lines(started, message(text), completed());

/** Prüfung mit einer Attrappe, deren Verhalten `script` (JavaScript) bestimmt; Prompt und Argumente legt sie in `seen` ab. */
function setup(t: TestContext, script: string, extra: Partial<CodexReviewInput> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sf-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportDir = join(dir, "berichte"), cwd = join(dir, "checkout"), seen = join(dir, "seen.json"), fake = join(dir, "codex.mjs");
  mkdirSync(reportDir);
  mkdirSync(cwd);
  writeFileSync(fake, `import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const prompt = readFileSync(0, "utf8");
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ prompt, args: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
${script}
`);
  const logs: string[] = [];
  const input: CodexReviewInput = {
    pr: 12, headSha: HEAD, baseSha: BASE, round: 1, reportDir, prText: "PR-Text", issueText: "Titel\n\n**Risikoklasse: B**",
    launch: (args) => ({ cmd: [process.execPath, fake, ...args], cwd, env: { PATH: process.env.PATH ?? "" } }),
    runnerUid: 1001, killGraceMs: 300, log: (event, data) => { logs.push(JSON.stringify({ event, ...data })); }, ...extra,
  };
  return { dir, reportDir, cwd, seen: () => JSON.parse(readFileSync(seen, "utf8")), logs, input, reports: () => readdirSync(reportDir) };
}
const print = (stdout: string, code = 0, stderr = "") =>
  `process.stderr.write(${JSON.stringify(stderr)}); process.stdout.write(${JSON.stringify(stdout)}, () => process.exit(${code}));`;

test("PASS: Codex bekommt den Prompt per stdin, der Bericht liegt im Ordner, Tokens sind übernommen, Kosten unbekannt", async (t) => {
  const s = setup(t, print(answer("Keine Befunde.\n\nURTEIL: PASS")));
  const r = await startCodexReview(s.input).done;
  assert.equal(r.outcome, "PASS");
  assert.equal(r.reason, null);
  assert.equal(r.risk, "B");
  assert.equal(r.reportPath, join(s.reportDir, "codex-pr12-r1.txt"));
  assert.deepEqual(r.usage, { inputTokens: 24763, cachedInputTokens: 24448, cacheWriteTokens: 0, outputTokens: 122, reasoningTokens: 40, totalTokens: 24885 });
  assert.equal(r.costUsd, null);
  const report = readFileSync(r.reportPath, "utf8");
  for (const x of ["Keine Befunde.", HEAD, "24763", "Kosten: unbekannt"]) assert.ok(report.includes(x), x);
  assert.equal(statSync(r.reportPath).mode & 0o777, 0o600);
  const seen = s.seen();
  assert.ok(seen.prompt.includes("PR-Text") && seen.prompt.includes(HEAD) && seen.prompt.includes("Risikoklasse: B"));
  assert.equal(seen.args[0], "exec");
  assert.ok(seen.args.includes("--json"));
  assertLocked(seen.args);
  assert.ok(!seen.args.some((a: string) => a.includes("PR-Text")), "Prompt steht nicht in der Prozessliste");
});

test("Der Aufruf erbt die Umgebung des Runners nicht", async (t) => {
  process.env.SF_TEST_NICHT_ERBEN = "x";
  t.after(() => { delete process.env.SF_TEST_NICHT_ERBEN; });
  const s = setup(t, print(answer("URTEIL: PASS")));
  await startCodexReview(s.input).done;
  assert.equal(s.seen().env.SF_TEST_NICHT_ERBEN, undefined);
});

test("Urteil: nur genau eine eindeutige Zeile der Abschlussantwort zählt", async (t) => {
  const cases: [string, string, string][] = [
    ["FAIL", "runner/x.ts:1 Fehler\nURTEIL: FAIL", "FAIL"],
    ["CRLF", "Text\r\nURTEIL: PASS\r\n", "PASS"],
    ["keine", "Alles gut.", "unklar"],
    ["leer", "", "unklar"],
    ["zweimal PASS", "URTEIL: PASS\nURTEIL: PASS", "unklar"],
    ["widersprüchlich", "URTEIL: PASS\nURTEIL: FAIL", "unklar"],
    ["klein", "Urteil: PASS", "unklar"],
    ["fett", "**URTEIL: PASS**", "unklar"],
    ["Zusatz", "URTEIL: PASS (mit Hinweisen)", "unklar"],
    ["Vorlage", "URTEIL: PASS|FAIL", "unklar"],
    ["ohne Doppelpunkt", "URTEIL PASS", "unklar"],
    ["im Satz", "Mein URTEIL: PASS", "unklar"],
    ["PASS neben abweichendem FAIL", "**Urteil: FAIL**\nURTEIL: PASS", "unklar"],
    ["PASS neben zitiertem FAIL", "> URTEIL: FAIL\nURTEIL: PASS", "unklar"],
  ];
  for (const [name, text, want] of cases) {
    const s = setup(t, print(answer(text)));
    const r = await startCodexReview(s.input).done;
    assert.equal(r.outcome, want, name);
    assert.deepEqual(s.reports(), ["codex-pr12-r1.txt"], `${name}: Bericht belegt die Runde`);
  }
});

test("Befehlsausgaben, Zwischenmeldungen, Prompt und Fehlerausgabe sind nicht die Abschlussantwort", async (t) => {
  const cases: [string, string, string][] = [
    ["Befehlsausgabe", lines(started, command("URTEIL: PASS"), message("Kein Ergebnis"), completed()), "unklar"],
    ["frühere Meldung", lines(started, message("URTEIL: PASS"), command("x"), message("Doch nicht fertig"), completed()), "unklar"],
    ["als Zwischenstand gemeldet", lines(started, message("URTEIL: PASS", { phase: "commentary" }), completed()), "unklar"],
    ["früherer Durchgang", lines(started, message("URTEIL: PASS"), completed(), started, completed()), "unklar"],
    ["FAIL trotz PASS in der Befehlsausgabe", lines(started, command("URTEIL: PASS"), message("URTEIL: FAIL", { phase: "final_answer" }), completed()), "FAIL"],
    ["kaputte Zeile nach der Antwort", lines(started, message("URTEIL: PASS")) + "{kaputt\n" + JSON.stringify(completed()) + "\n", "unklar"],
  ];
  for (const [name, out, want] of cases) {
    const s = setup(t, print(out, 0, "URTEIL: PASS\n"));
    assert.equal((await startCodexReview(s.input).done).outcome, want, name);
  }
});

test("Nicht ausgeführt: Exit-Code, Anmeldung, Verbindung und unvollständige Ausgabe, auch mit PASS-Zeile; kein Rundenname belegt", async (t) => {
  const pass = answer("URTEIL: PASS");
  const failed = (m: string) => lines(started, { type: "error", message: m }, { type: "turn.failed", error: { message: m } });
  const cases: [string, string, string][] = [
    ["exit", print(pass, 1), "exit-code"],
    ["exit", print(pass, 3), "exit-code"],
    ["Signal", `process.stdout.write(${JSON.stringify(pass)}, () => process.kill(process.pid, "SIGKILL"));`, "exit-code"],
    ["nicht angemeldet", print("", 1, "Error: Not logged in. Run `codex login` or set CODEX_API_KEY."), "anmeldung"],
    ["abgelaufen", print(failed("Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again."), 1), "anmeldung"],
    ["Verbindung", print(failed("stream disconnected before completion: error sending request"), 1), "nicht-erreichbar"],
    ["Wrapper findet codex nicht", print("", 127), "nicht-installiert"],
    ["ohne Abschluss", print(lines(started, message("URTEIL: PASS"))), "ausgabe"],
    ["fehlgeschlagen trotz Exit 0", print(lines(started, message("URTEIL: PASS"), { type: "turn.failed", error: { message: "x" } })), "ausgabe"],
    ["kein JSON", print("URTEIL: PASS\n"), "ausgabe"],
    ["leer", print(""), "ausgabe"],
  ];
  for (const [name, script, reason] of cases) {
    const s = setup(t, script);
    const r = await startCodexReview(s.input).done;
    assert.equal(r.outcome, "nicht ausgeführt", name);
    assert.equal(r.reason, reason, name);
    assert.ok(r.detail, name);
    assert.equal(r.reportPath, null, name);
    assert.deepEqual(s.reports(), [], name);
  }
});

test("Nicht ausgeführt: Codex fehlt, Zugangsdatei fehlt, Arbeitsordner fehlt, Startvorbereitung scheitert, ungültige Angaben", async (t) => {
  const s = setup(t, print(answer("URTEIL: PASS")));
  const env = { PATH: "" };
  const cases: [string, Partial<CodexReviewInput>, string][] = [
    ["Programm fehlt", { launch: (args) => ({ cmd: [join(s.dir, "gibtsnicht"), ...args], cwd: s.cwd, env }) }, "nicht-installiert"],
    ["Zugangsdatei fehlt", { authFile: join(s.dir, "auth.json") }, "zugangsdatei"],
    ["Arbeitsordner fehlt", { launch: (args) => ({ cmd: [process.execPath, ...args], cwd: join(s.dir, "weg"), env }) }, "start"],
    ["Vorbereitung wirft", { launch: async () => { throw new Error("Sandbox fehlt"); } }, "start"],
    ["leerer Befehl", { launch: () => ({ cmd: [], cwd: s.cwd, env }) }, "start"],
    ["PR-Nummer", { pr: 0 }, "eingabe"],
    ["Runde", { round: 1.5 }, "eingabe"],
    ["Kopf", { headSha: "main" }, "eingabe"],
    ["Berichtsordner fehlt", { reportDir: join(s.dir, "keiner") }, "bericht"],
  ];
  for (const [name, extra, reason] of cases) {
    const r = await startCodexReview({ ...s.input, ...extra }).done;
    assert.deepEqual([r.outcome, r.reason, r.reportPath], ["nicht ausgeführt", reason, null], name);
  }
  assert.deepEqual(s.reports(), []);
  assert.equal(existsSync(join(s.dir, "seen.json")), false, "Attrappe lief nie");
});

test("Die Zugangsdatei wird nur auf Existenz geprüft, nie gelesen", async (t) => {
  const s = setup(t, print(answer("URTEIL: PASS")));
  const authFile = join(s.dir, "auth.json");
  writeFileSync(authFile, "x", { mode: 0o000 }); // unlesbar: Ein Leseversuch schlüge (ohne root) fehl
  assert.equal((await startCodexReview({ ...s.input, authFile }).done).outcome, "PASS");
});

test("Vorhandene Berichte und Links bleiben unangetastet, Codex startet dann gar nicht", async (t) => {
  const s = setup(t, print(answer("URTEIL: PASS")));
  const path = join(s.reportDir, "codex-pr12-r1.txt"), ziel = join(s.dir, "ziel.txt");
  writeFileSync(path, "alt");
  const r = await startCodexReview(s.input).done;
  assert.deepEqual([r.outcome, r.reason], ["nicht ausgeführt", "bericht"]);
  assert.equal(readFileSync(path, "utf8"), "alt");
  rmSync(path);
  symlinkSync(ziel, path);
  assert.equal((await startCodexReview(s.input).done).reason, "bericht");
  assert.equal(existsSync(ziel), false);
  assert.equal(existsSync(join(s.dir, "seen.json")), false);
  const link = join(s.dir, "link");
  symlinkSync(s.reportDir, link);
  assert.equal((await startCodexReview({ ...s.input, round: 2, reportDir: link }).done).reason, "bericht", "Ordner selbst ist ein Link");
});

test("Entsteht der Bericht einer Runde während der Prüfung, wird er nicht überschrieben und es gibt kein PASS", async (t) => {
  const s = setup(t, "");
  const path = join(s.reportDir, "codex-pr12-r1.txt");
  writeFileSync(join(s.dir, "codex.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path)}, "fremd"); ${print(answer("URTEIL: PASS"))}`);
  const r = await startCodexReview(s.input).done;
  assert.deepEqual([r.outcome, r.reason, r.reportPath], ["nicht ausgeführt", "bericht", null]);
  assert.equal(readFileSync(path, "utf8"), "fremd");
});

test("Vorberichte dieses PRs gehen in Rundenfolge in den Prompt ein, fremde und Links nicht", async (t) => {
  const s = setup(t, print(answer("URTEIL: PASS")), { round: 11 });
  writeFileSync(join(s.dir, "geheim.txt"), "NICHT-LESEN");
  for (const [name, text] of [["codex-pr12-r10.txt", "BEFUND-ZEHN"], ["codex-pr12-r2.txt", "BEFUND-ZWEI"], ["codex-pr123-r1.txt", "FREMD"], ["codex-pr12-r1.txt.bak", "FREMD"]]) {
    writeFileSync(join(s.reportDir, name), text);
  }
  symlinkSync(join(s.dir, "geheim.txt"), join(s.reportDir, "codex-pr12-r3.txt"));
  assert.equal((await startCodexReview(s.input).done).outcome, "PASS");
  const { prompt } = s.seen();
  assert.ok(prompt.indexOf("BEFUND-ZWEI") > 0 && prompt.indexOf("BEFUND-ZWEI") < prompt.indexOf("BEFUND-ZEHN"));
  assert.doesNotMatch(prompt, /FREMD|NICHT-LESEN/);
  assert.match(prompt, /codex-pr12-r3\.txt\n\(nicht lesbar\)/);
});

test("Fehlende Tokens bleiben unbekannt, nie 0", async (t) => {
  const zero = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
  for (const usage of [undefined, null, {}, zero]) { // Codex schreibt Nullen, wenn der Dienst keinen Verbrauch gemeldet hat
    const s = setup(t, print(lines(started, message("URTEIL: PASS"), { type: "turn.completed", usage })));
    const r = await startCodexReview(s.input).done;
    assert.equal(r.outcome, "PASS");
    assert.equal(r.usage, null, JSON.stringify(usage));
    assert.match(readFileSync(r.reportPath!, "utf8"), /Tokens: unbekannt/);
  }
});

test("Markertest: Geheimnisse aus Ausgabe und Fehlerausgabe stehen weder in Bericht noch Log noch Ergebnis", async (t) => {
  const bekannt = "Marker geheim/äöü-4711", muster = "sk-proj-SYNTHETISCH0123456789";
  const text = `Fund: ${bekannt} und ${muster}\n`;
  for (const [out, code] of [[answer(`${text}URTEIL: FAIL`), 0], [answer(`${text}URTEIL: PASS`), 1],
    [lines(started, { type: "error", message: text }, { type: "turn.failed", error: { message: text } }), 1]] as const) {
    const s = setup(t, print(out, code, text), { secrets: [bekannt], issueText: `Issue ${text}` });
    const r = await startCodexReview(s.input).done;
    const all = [JSON.stringify(r), ...s.logs, ...s.reports().map((f) => readFileSync(join(s.reportDir, f), "utf8"))].join("\n");
    assert.ok(s.logs.length > 0);
    assert.ok(!all.includes(bekannt) && !all.includes(muster) && !all.includes("4711") && !all.includes("SYNTHETISCH"), all);
    assert.doesNotMatch(s.seen().prompt, /4711|SYNTHETISCH/, "auch nicht an Codex");
    if (code === 0) assert.ok(r.outcome === "FAIL" && all.includes("[Zugangsdaten entfernt]"));
  }
  const s = setup(t, "", { secrets: [bekannt], launch: () => { throw new Error(text); } });
  assert.doesNotMatch(JSON.stringify(await startCodexReview(s.input).done) + s.logs.join(), /4711|SYNTHETISCH/);
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(ok: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error("Wartezeit abgelaufen");
}
/** Attrappe mit zwei Kindern, eines in eigener Sitzung (so startet Codex seine Befehle), alle ignorieren SIGTERM. */
const hanging = `
process.on("SIGTERM", () => {});
const stur = ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdout.write('da')"];
const kinder = [spawn(process.execPath, stur, { stdio: ["ignore", "pipe", "inherit"] }), spawn(process.execPath, stur, { detached: true, stdio: ["ignore", "pipe", "inherit"] })];
await Promise.all(kinder.map((k) => new Promise((r) => k.stdout.once("data", r))));
process.stdout.write(${JSON.stringify(answer("URTEIL: PASS"))});
writeFileSync("pids.tmp", JSON.stringify([process.pid, ...kinder.map((k) => k.pid)]));
(await import("node:fs")).renameSync("pids.tmp", "pids.json");
setInterval(() => {}, 1000);`;
const pids = (cwd: string): number[] => JSON.parse(readFileSync(join(cwd, "pids.json"), "utf8"));

test("Zeitgrenze beendet Codex samt Kindprozessen: nicht ausgeführt trotz PASS-Zeile", async (t) => {
  const s = setup(t, hanging, { timeoutMs: 2500 });
  const r = await startCodexReview(s.input).done;
  assert.deepEqual([r.outcome, r.reason, r.reportPath], ["nicht ausgeführt", "zeitgrenze", null]);
  const all = pids(s.cwd);
  assert.equal(all.length, 3);
  await until(() => !all.some(alive));
  assert.deepEqual(s.reports(), []);
});

test("Abbruch von außen beendet Codex samt Kindprozessen; der Poll sieht den Stand ohne zu warten", async (t) => {
  const s = setup(t, hanging);
  const review = startCodexReview(s.input);
  assert.equal(review.result(), null);
  await until(() => existsSync(join(s.cwd, "pids.json")));
  review.abort();
  review.abort(); // mehrfacher Aufruf ist harmlos
  const r = await review.done;
  assert.deepEqual([r.outcome, r.reason, r.reportPath], ["nicht ausgeführt", "abgebrochen", null]);
  assert.equal(review.result(), r);
  await until(() => !pids(s.cwd).some(alive));
});

test("Abbruch während der Startvorbereitung startet Codex nicht mehr", async (t) => {
  const s = setup(t, print(answer("URTEIL: PASS")));
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const review = startCodexReview({ ...s.input, launch: async (args, signal) => { await gate; return s.input.launch(args, signal); } });
  review.abort();
  const r = await review.done;
  assert.equal(r.reason, "abgebrochen");
  release();
  await new Promise((x) => setTimeout(x, 200));
  assert.equal(existsSync(join(s.dir, "seen.json")), false);
});

test("Nach dem Ende bleibt kein Kindprozess übrig, und ein offenes stdout hält die Prüfung nicht auf", async (t) => {
  const s = setup(t, `const k = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
writeFileSync("pids.json", JSON.stringify([k.pid]));
${print(answer("URTEIL: PASS"))}`);
  assert.equal((await startCodexReview(s.input).done).outcome, "PASS");
  await until(() => !pids(s.cwd).some(alive));
});

test("Vorgabe der Zeitgrenze: 30 Minuten, auch wenn mehr verlangt wird", async (t) => {
  for (const timeoutMs of [undefined, 24 * 3_600_000]) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup(t, "", { timeoutMs, launch: () => new Promise(() => {}) }); // hängt schon in der Vorbereitung
    const review = startCodexReview(s.input);
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(1_799_999);
    await new Promise((r) => setImmediate(r));
    assert.equal(review.result(), null);
    t.mock.timers.tick(1);
    assert.equal((await review.done).reason, "zeitgrenze");
    t.mock.timers.reset();
  }
});

test("Ohne Sperren kein Codex-Aufruf: Die Startvorbereitung kann sie weder weglassen noch aufheben", async (t) => {
  const s = setup(t, print(answer("URTEIL: PASS")));
  const fake = join(s.dir, "codex.mjs"), env = { PATH: "" };
  const cases: [string, (args: string[]) => string[]][] = [
    ["ohne Argumente", () => []],
    ["nur exec", () => ["exec", "-"]],
    ["ohne Profil", (a) => a.filter((x) => !x.startsWith("default_permissions"))],
    ["--sandbox davor", (a) => ["exec", "--sandbox", "read-only", ...a.slice(1)]],
    ["-s davor", (a) => ["-s", "read-only", ...a]],
    ["sandbox_mode davor", (a) => ["exec", "-c", 'sandbox_mode="danger-full-access"', ...a.slice(1)]],
    ["umgangene Sperre", (a) => ["exec", "--dangerously-bypass-approvals-and-sandbox", ...a.slice(1)]],
    ["angehängt", (a) => [...a, "--yolo"]],
  ];
  for (const [name, change] of cases) {
    const r = await startCodexReview({ ...s.input, launch: (args) => ({ cmd: [process.execPath, fake, ...change(args)], cwd: s.cwd, env }) }).done;
    assert.deepEqual([r.outcome, r.reason], ["nicht ausgeführt", "isolation"], name);
  }
  // Als root nur mit Kontowechsel, und nie zu root
  for (const prefix of [[], ["/usr/bin/sudo", "-n", "-H", "-u", "root", "--"], ["/usr/bin/sudo", "-n", "-H", "-u", "#0", "--"]]) {
    const r = await startCodexReview({ ...s.input, runnerUid: 0, launch: (args) => ({ cmd: [...prefix, process.execPath, fake, ...args], cwd: s.cwd, env }) }).done;
    assert.deepEqual([r.outcome, r.reason], ["nicht ausgeführt", "isolation"], prefix.join(" "));
  }
  assert.equal(existsSync(join(s.dir, "seen.json")), false, "Attrappe lief nie");
});

test("Der Bericht geht an das genannte Konto; misslingt die Übergabe, bleibt keine Datei und es gibt kein PASS", { skip: process.getuid?.() === 0 ? "root darf jede Datei übergeben" : false }, async (t) => {
  const own = { uid: process.getuid!(), gid: process.getgid!() };
  for (const [reportOwner, want] of [[own, "PASS"], [{ uid: 0, gid: 0 }, "nicht ausgeführt"]] as const) {
    const s = setup(t, print(answer("URTEIL: PASS")));
    const r = await startCodexReview({ ...s.input, launch: async (args, signal) => ({ ...await s.input.launch(args, signal), reportOwner }) }).done;
    assert.deepEqual([r.outcome, r.reason, s.reports().length], want === "PASS" ? [want, null, 1] : [want, "bericht", 0]);
  }
});
