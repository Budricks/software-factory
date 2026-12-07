import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("factory-access: list, manuell markieren und löschen über FACTORY_CONFIG", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-access-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ dataDir: dir, access: { stateFile: join(dir, "marks.jsonl"),
    cascade: [{ id: "claude-oauth", provider: "claude", oauthTokenFile: join(dir, "nicht-gelesen.token") }],
  } }));
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "factory-access.ts"), ...args], {
    encoding: "utf8", env: { ...process.env, FACTORY_CONFIG: path },
  });
  assert.match(run("list").stdout, /claude-oauth\tclaude\tverfügbar/);
  assert.equal(run("mark", "claude-oauth").status, 0);
  assert.match(run("list").stdout, /claude-oauth\tclaude\tGuthaben erschöpft seit/);
  assert.equal(run("mark", "claude-oauth", "--clear").status, 0);
  assert.match(run("list").stdout, /claude-oauth\tclaude\tverfügbar/);
  assert.equal(run("mark", "unbekannt").status, 1);
});
