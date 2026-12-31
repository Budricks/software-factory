import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Die Probe selbst testet runner/codex-isolation.test.ts mit Attrappen; hier nur, dass das Skript ohne root nichts anfasst.
test("codex-probe lehnt den Start ohne root ab und legt nichts an", { skip: process.getuid?.() === 0 ? "braucht einen Testnutzer ohne root" : false }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-codex-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ repos: [], codexStation: { enabled: false, account: "pruefer", codexBin: "/gibt/es/nicht", workRoot: join(dir, "arbeit") } }));
  const r = spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "codex-probe.ts")], { encoding: "utf8", env: { ...process.env, FACTORY_CONFIG: config } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /als root[\s\S]*PROBE NICHT BESTANDEN/);
  assert.deepEqual(readdirSync(dir), ["config.json"]);
});
