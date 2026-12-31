// Prozessende einer Codex-Prüfung (#169): Nachfahren in eigener Sitzung, deren Elternprozess schon fort ist. Braucht `ps`.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./codex-process.ts";

const alive = (pid: number) => { try { process.kill(pid, 0); } catch { return false; } return !/^Z/.test(spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()); };
async function until(ok: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error("Wartezeit abgelaufen");
}
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sf-prozess-"));
  const at = (name: string) => join(dir, name);
  const pid = (name: string) => Number(readFileSync(at(name), "utf8"));
  t.after(() => {
    if (existsSync(at("waise"))) try { process.kill(pid("waise"), "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const start = (script: string, signal: AbortSignal) => {
    writeFileSync(at("lauf.mjs"), `import { spawn } from "node:child_process"; import { existsSync, renameSync, writeFileSync } from "node:fs";\n${script}`);
    return runProcess({ cmd: [process.execPath, at("lauf.mjs")], cwd: dir, env: { PATH: process.env.PATH ?? "" } }, { input: "", signal, graceMs: 200, trackMs: 50, onLine() {} });
  };
  return { at, pid, start };
}
/** Ein Zwischenprozess startet die Waise in eigener Sitzung und endet kurz darauf; danach geht es mit `then` weiter */
const orphan = (then: string) => `
const zwischen = \`const k = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
k.unref(); require("node:fs").writeFileSync("waise", String(k.pid)); setTimeout(() => {}, 600);\`;
spawn(process.execPath, ["-e", zwischen], { stdio: "ignore" }).on("exit", () => { writeFileSync("fertig", ""); ${then} });`;

test("Abbruch beendet auch einen Nachfahren in eigener Sitzung, dessen Elternprozess schon vorher endete", async (t) => {
  const s = setup(t), c = new AbortController();
  const end = s.start(orphan("setInterval(() => {}, 1000);"), c.signal);
  await until(() => existsSync(s.at("fertig")));
  assert.equal(alive(s.pid("waise")), true);
  c.abort();
  assert.equal((await end).stopped, true);
  await until(() => !alive(s.pid("waise")), 2_000);
});

test("Nach regulärem Ende bleibt ein solcher Nachfahre ebenfalls nicht übrig, Unbeteiligte schon", async (t) => {
  const s = setup(t);
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(() => { other.kill("SIGKILL"); });
  assert.equal((await s.start(orphan("process.exit(0);"), new AbortController().signal)).code, 0);
  await until(() => !alive(s.pid("waise")), 2_000);
  assert.equal(alive(other.pid!), true);
});

test("Ende von Codex: Ein eben erst gestarteter Befehl in eigener Sitzung endet mit, auch wenn sein Elternprozess in der Gruppe noch läuft", async (t) => {
  const s = setup(t);
  // Der Zwischenprozess lebt über das Ende hinaus; beide entstehen erst unmittelbar davor
  const late = `const k = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
require("node:fs").writeFileSync("w", String(k.pid)); require("node:fs").renameSync("w", "waise"); setInterval(() => {}, 1000);`;
  await s.start(`setTimeout(() => { spawn(process.execPath, ["-e", ${JSON.stringify(late)}], { stdio: "ignore" }); setInterval(() => { if (existsSync("waise")) process.exit(0); }, 1); }, 400);`, new AbortController().signal);
  await until(() => !alive(s.pid("waise")), 2_000);
});

for (const reused of [true, false]) test(`Prozessnummer ${reused ? "neu vergeben (andere Startzeit): Der fremde Prozess bleibt" : "unverändert: Der Nachfahre wird beendet"}`, async (t) => {
  const s = setup(t), c = new AbortController(), PATH = process.env.PATH;
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(() => { process.env.PATH = PATH; c.abort(); other.kill("SIGKILL"); });
  // Nachgestellte Prozessliste: `other` ist erst Kind des Laufs, nach dem Umschalten Waise, mit gleicher oder neuer Startzeit
  writeFileSync(s.at("ps"), `#!/bin/sh
echo x >> '${s.at("gelesen")}'
run=$(cat '${s.at("nummer")}' 2>/dev/null) || run=999999
line() { echo "$1 $2 $1 S Thu Jan  1 $3 2026 x"; }
line ${process.pid} 1 10:00:00
line $run ${process.pid} 11:00:00
if [ -e '${s.at("neu")}' ]; then line ${other.pid} 1 ${reused ? "13:00:00" : "12:00:01"}; else line ${other.pid} $run 12:00:00; fi
`);
  chmodSync(s.at("ps"), 0o755);
  process.env.PATH = `${s.at(".")}:${PATH}`;
  const end = s.start(`writeFileSync("n", String(process.pid)); renameSync("n", "nummer"); setInterval(() => {}, 1000);`, c.signal);
  await until(() => existsSync(s.at("nummer")));
  const reads = () => existsSync(s.at("gelesen")) ? readFileSync(s.at("gelesen"), "utf8").length : 0, before = reads();
  await until(() => reads() >= before + 6); // mindestens zwei vollständige Lesungen
  writeFileSync(s.at("neu"), "");
  c.abort();
  await end;
  if (reused) assert.equal(alive(other.pid!), true); else await until(() => !alive(other.pid!), 2_000);
});
