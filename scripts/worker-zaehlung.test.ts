// worker-zaehlung: Zählweise der Test-Worker (Vitest, Playwright) im Job-Container.
// Ausführen: node --experimental-strip-types --test scripts/

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auswerten, cpuQuote, rolle } from "./worker-zaehlung.ts";

test("Rolle aus der Kommandozeile: Vitest-Haupt, Fork-Worker und Watchdog", () => {
  assert.equal(rolle("node /tmp/ee/node_modules/.bin/vitest run"), "vitest-haupt");
  assert.equal(rolle("/usr/bin/node --experimental-import-meta-resolve --require /tmp/ee/node_modules/vitest/suppress-warnings.cjs /tmp/ee/node_modules/vitest/dist/workers/forks.js"), "vitest-worker");
  assert.equal(rolle("vitest-watchdog"), "vitest-watchdog");
});

test("Rolle aus der Kommandozeile: Playwright-Haupt, Worker-Prozess, Browser und Webserver", () => {
  assert.equal(rolle("node /tmp/ee/node_modules/.bin/playwright test"), "playwright-haupt");
  assert.equal(rolle("/usr/bin/node /tmp/ee/node_modules/playwright/lib/worker/workerProcessEntry.js"), "playwright-worker");
  assert.equal(rolle("/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell --disable-field-trial-config --headless"), "browser");
  assert.equal(rolle("/ms-playwright/chromium-1254/chrome-linux64/chrome --type=renderer"), "browser");
  assert.equal(rolle("next-server (v16.4.6)"), "webserver");
  assert.equal(rolle("npm run start:demo"), "andere");
});

const haupt = { pid: 10, cmdline: "node /x/node_modules/.bin/vitest run", threads: ["node-MainThread", "libuv-worker", "WorkerThread", "WorkerThread"] };
const fork = (pid: number) => ({ pid, cmdline: "node /x/node_modules/vitest/dist/workers/forks.js", threads: ["node-MainThread", "node-V8Worker"] });

test("Auswertung: nacheinander gestartete Forks zählen gesamt, aber nicht gleichzeitig", () => {
  const a = auswerten([[haupt, fork(11)], [haupt, fork(12)], [haupt, fork(13), fork(14)]]);
  assert.equal(a.stichproben, 3);
  assert.deepEqual(a.rollen["vitest-worker"], { gleichzeitigMax: 2, verschiedenGesamt: 4, threadsMax: 4, workerThreadsMax: 0 });
  assert.deepEqual(a.rollen["vitest-haupt"], { gleichzeitigMax: 1, verschiedenGesamt: 1, threadsMax: 4, workerThreadsMax: 2 });
  assert.equal(a.rollen["playwright-worker"], undefined);
});

test("cgroup cpu.max: Quote in CPUs, unbegrenzt als null", () => {
  assert.equal(cpuQuote("max 100000\n"), null);
  assert.equal(cpuQuote("200000 100000\n"), 2);
  assert.equal(cpuQuote("150000 100000"), 1.5);
  assert.equal(cpuQuote(""), null);
});

// Nachbau eines Testlaufs: zwei Fork-Worker nacheinander, dann zwei gleichzeitig (wie Vitest mit Pool „forks“)
function nachbau() {
  const dir = mkdtempSync(join(tmpdir(), "sf-worker-"));
  const forks = join(dir, "node_modules/vitest/dist/workers/forks.js");
  mkdirSync(join(forks, ".."), { recursive: true });
  writeFileSync(forks, "setTimeout(() => {}, 700);\n");
  const lauf = join(dir, "lauf.mjs");
  writeFileSync(lauf, `import { fork } from "node:child_process";
const eins = () => new Promise((r) => fork(${JSON.stringify(forks)}).on("exit", r));
await eins(); await eins(); await Promise.all([eins(), eins()]);
process.exit(Number(process.env.SF_EXIT ?? 0));
`);
  return { dir, lauf };
}
const skript = join(import.meta.dirname, "worker-zaehlung.ts");

test("Messlauf: zählt Fork-Worker eines echten Prozessbaums, hält Umgebung und Exitcode fest", () => {
  const { dir, lauf } = nachbau();
  const r = spawnSync(process.execPath, [skript, "--intervall", "50", "--", process.execPath, lauf],
    { cwd: dir, env: { ...process.env, SF_EXIT: "3" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(r.stdout);
  assert.equal(m.exitCode, 3);
  assert.equal(m.abgebrochen, false);
  assert.equal(m.zaehlung.rollen["vitest-worker"].verschiedenGesamt, 4);
  assert.equal(m.zaehlung.rollen["vitest-worker"].gleichzeitigMax, 2);
  assert.equal(typeof m.umgebung.availableParallelism, "number");
  assert.equal(m.umgebung.versionen.uv, process.versions.uv);
});

test("Messlauf mit Zeitgrenze: bricht den Prozessbaum ab und meldet eine Stichprobe", () => {
  const { dir, lauf } = nachbau();
  const r = spawnSync(process.execPath, [skript, "--intervall", "50", "--max-sekunden", "1", "--", process.execPath, lauf],
    { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(r.stdout);
  assert.equal(m.abgebrochen, true);
  assert.ok(m.zaehlung.rollen["vitest-worker"].verschiedenGesamt >= 1);
});

test("Messlauf mit Zeitgrenze: beendet auch Nachfahren in eigener Prozessgruppe (z. B. Playwright-Webserver)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-worker-"));
  const pidDatei = join(dir, "pid");
  const lauf = join(dir, "lauf.mjs");
  writeFileSync(lauf, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const k = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
writeFileSync(${JSON.stringify(pidDatei)}, String(k.pid));
setTimeout(() => {}, 30000);
`);
  const r = spawnSync(process.execPath, [skript, "--intervall", "50", "--max-sekunden", "1", "--", process.execPath, lauf], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const pid = Number(readFileSync(pidDatei, "utf8"));
  let lebt = true;
  for (let i = 0; i < 40 && lebt; i++) {
    try { process.kill(pid, 0); spawnSync("sleep", ["0.1"]); } catch { lebt = false; }
  }
  if (lebt) process.kill(pid, "SIGKILL");
  assert.equal(lebt, false, "abgesetzter Nachfahre läuft nach dem Abbruch weiter");
});
