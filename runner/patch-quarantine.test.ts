import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expireBlockedPatches, saveBlockedPatch } from "./patch-quarantine.ts";

test("Quarantäne löscht nach genau 14 Tagen und entfernt den leeren Ordner", t => {
  const parent = mkdtempSync(join(tmpdir(), "sf-retention-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const q = { dir: join(parent, "patches"), uid: process.getuid!() };
  const now = Date.now(), ttl = 14 * 86_400_000;
  saveBlockedPatch(q, "a/b", 1, 1, crypto.randomUUID(), now);
  saveBlockedPatch(q, "a/b", 1, 2, crypto.randomUUID(), now + 1000);
  assert.equal(statSync(q.dir).uid, q.uid);
  assert.equal(expireBlockedPatches(q, now + ttl - 1), 0);
  assert.equal(expireBlockedPatches(q, now + ttl), 1);
  assert.equal(readdirSync(q.dir).length, 1);
  assert.equal(expireBlockedPatches(q, now + ttl + 1000), 1);
  assert.equal(existsSync(q.dir), false);
  assert.equal(expireBlockedPatches(q, now + ttl + 1000), 0);
});

test("Quarantäne lehnt verlinkte, fremde oder lesbarere Ablagen ab", t => {
  const parent = mkdtempSync(join(tmpdir(), "sf-owner-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const target = join(parent, "target"), link = join(parent, "link");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, link);
  const uid = process.getuid!();
  for (const q of [{ dir: link, uid }, { dir: target, uid: uid + 1 }]) {
    assert.throws(() => saveBlockedPatch(q, "a/b", 2, 1, crypto.randomUUID()));
    assert.throws(() => expireBlockedPatches(q));
  }
  chmodSync(target, 0o750);
  assert.throws(() => saveBlockedPatch({ dir: target, uid }, "a/b", 2, 1, crypto.randomUUID()));
  assert.deepEqual(readdirSync(target), []);
});
