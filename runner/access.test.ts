import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessCascade, accessMarks, chooseAccess, markAccess } from "./access.ts";
import { dockerRunArgs, type Config } from "./main.ts";
import { getProvider } from "./provider.ts";

const now = Date.parse("2026-12-07T19:00:00Z");
const day = 24 * 60 * 60 * 1000;
const order = [
  { id: "anthropic-key-1", provider: "claude", keyFile: "/etc/software-factory/anthropic-1.key" },
  { id: "anthropic-key-2", provider: "claude", keyFile: "/etc/software-factory/anthropic-2.key" },
  { id: "openai", provider: "openai", keyFile: "/etc/software-factory/openai.key" },
  { id: "claude-oauth", provider: "claude", oauthTokenFile: "/etc/software-factory/claude.token" },
] as const;

function config(t: { after: (fn: () => void) => void }) {
  const dataDir = mkdtempSync(join(tmpdir(), "sf-access-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, access: { cascade: [...order], stateFile: join(dataDir, "custom", "marks.jsonl") } };
}

test("Limit läuft exakt am Reset ab und der vordere Zugang wird wieder wählbar", (t) => {
  const cfg = config(t);
  const reset = now + 60_000;
  markAccess(cfg, order[0].id, "limit", now, reset);
  const pick = (at: number) => chooseAccess(cfg.access.cascade, accessMarks(cfg, at)).entry?.id;
  assert.equal(pick(reset - 1), order[1].id);
  assert.equal(pick(reset), order[0].id);
  markAccess(cfg, order[0].id, "limit", now);
  assert.equal(pick(now + day - 1), order[1].id);
  assert.equal(pick(now + day), order[0].id);
});

test("Mehrzeiliger Claude-Limitfehler hält den Zugang bis zum gemeldeten Reset gesperrt", (t) => {
  const cfg = config(t);
  const markedAt = Date.parse("2026-12-07T20:00:00Z");
  const reset = "2026-12-09T20:00:00Z";
  writeFileSync(join(cfg.dataDir, "claude.jsonl"), JSON.stringify({
    type: "result", is_error: true, result: `Usage limit reached (seven_day)\nResets at ${reset}`,
  }) + "\n");
  const error = getProvider("claude").readResult(cfg.dataDir, 1);
  assert.equal(error.errorKind, "limit");
  markAccess(cfg, order[0].id, error.errorKind, markedAt, error.resetAt);
  const pick = (at: number) => chooseAccess(cfg.access.cascade, accessMarks(cfg, at)).entry?.id;
  assert.equal(pick(markedAt + day + 3_600_000), order[1].id);
  assert.equal(pick(Date.parse(reset) - 1), order[1].id);
  assert.equal(pick(Date.parse(reset)), order[0].id);
});

test("Budgetmarke bleibt aktiv bis zum manuellen Löschen", (t) => {
  const cfg = config(t);
  markAccess(cfg, order[0].id, "budget", now);
  markAccess(cfg, order[0].id, "limit", now + 1);
  assert.deepEqual(accessMarks(cfg, now + 30 * day).get(order[0].id), { reason: "budget", markedAt: now });
  markAccess(cfg, order[0].id, null, now + 31 * day);
  assert.equal(accessMarks(cfg, now + 31 * day).has(order[0].id), false);
  assert.throws(() => markAccess(cfg, "unbekannt", "budget"), /Unbekannter Zugang/);
});

test("Konfiguration: genau ein Pfad, eindeutige IDs und keine OAuth-Datei für OpenAI", (t) => {
  const cfg = config(t);
  assert.deepEqual(accessCascade(cfg), order);
  assert.equal(accessCascade({}), undefined);
  for (const cascade of [[], [order[0], order[0]], [{ ...order[0], oauthTokenFile: "/token" }],
    [{ id: "x", provider: "openai", oauthTokenFile: "/token" }], [{ ...order[0], keyFile: "" }]]) {
    assert.throws(() => accessCascade({ access: { cascade } }), /access\.cascade/);
  }
});

test("Docker bekommt genau den konfigurierten Zugang und keinen Wert im Argument", (t) => {
  const { dataDir } = config(t);
  const cred = join(dataDir, "test.key");
  const fake = "[Testwert]";
  writeFileSync(cred, fake, { mode: 0o600 });
  const cfg = { model: "opus", jobTimeoutMinutes: 90, openai: { defaultModel: "test" } } as Config;
  const job = { name: "sf-test", repo: "a/b", issue: 1, phase: "check" as const, mode: "new" as const, dir: "/d", scen: "/s", image: "x" };
  for (const [entry, variable] of [
    [{ ...order[0], keyFile: cred }, "ANTHROPIC_API_KEY"],
    [{ ...order[2], keyFile: cred }, "OPENAI_API_KEY"],
    [{ ...order[3], oauthTokenFile: cred }, "CLAUDE_CODE_OAUTH_TOKEN"],
  ] as const) {
    const r = dockerRunArgs(cfg, job, { provider: entry.provider }, { CLAUDE_CODE_OAUTH_TOKEN: "Altbestand" }, entry);
    assert.deepEqual(r.processEnv, { [variable]: fake });
    assert.equal(r.args.filter((a) => /^(ANTHROPIC_API_KEY|OPENAI_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)$/.test(a)).length, 1);
    assert.ok(r.args.includes(`sf.access=${entry.id}`));
    assert.ok(!r.args.join(" ").includes(fake));
  }
  const args = (keyFile: string) => dockerRunArgs(cfg, job, { provider: "claude" }, {}, { ...order[0], keyFile });
  chmodSync(cred, 0o644);
  assert.throws(() => args(cred), /0600/);
  chmodSync(cred, 0o400);
  assert.throws(() => args(cred), /0600/);
  chmodSync(cred, 0o600);
  const link = join(dataDir, "link");
  symlinkSync(cred, link);
  assert.throws(() => args(link), /Symlink/);
  assert.throws(() => args(dataDir), /reguläre Datei/);
});
