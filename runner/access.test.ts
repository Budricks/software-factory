import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessCascade, accessMarks, chooseAccess, markAccess } from "./access.ts";
import { dockerRunArgs, type Config } from "./main.ts";
import { getProvider } from "./provider.ts";
import { codexOutputReader, extraFailure } from "./codex-output.ts";
import { isLocked, jobArgs } from "./codex-lock.ts";
import { validateExtra } from "./extra.ts";

test("Zusatzstufe verweigert ungenaue Quellenfreigaben", () => {
  const source = { target: "a/b", issue: 7, repo: "x/y", commit: "a".repeat(40), path: "docs/a.md" };
  for (const invalid of [{ target: "*" }, { issue: 0 }, { repo: "x/.." }, { path: "../file.md" },
    { path: "auth.json" }, { path: ".git/config.md" }, { commit: "main" }]) {
    assert.throws(() => validateExtra({ sources: [{ ...source, ...invalid }] }));
  }
});

test("Zusatzstufe lehnt abweichende oder doppelte Modellargumente ab", () => {
  const job = { build: true, model: "selected" };
  const cmd = ["codex", ...jobArgs(job.build, job.model)];
  assert.ok(isLocked(cmd, 1001, job));
  assert.ok(!isLocked(cmd, 1001, { ...job, model: "different" }));
  assert.ok(!isLocked([...cmd.slice(0, 2), "--model=other", ...cmd.slice(2)], 1001, job));
  assert.throws(() => jobArgs(false, "--config"));
});

test("Zusatzstufe unterscheidet Fehler beim Aufruf von fehlenden Ergebnissen", () => {
  for (const [msg, kind] of [
    ["400 Bad Request: model test does not exist", "model"], ["model_not_found", "model"],
    ["429 Too Many Requests", "rate_limit"], ["invalid_request_error", "request"],
    ["503 Service Unavailable", "api"], ["connection refused", "network"],
    ["timed out", "timeout"], ["", "process"], ["401 Unauthorized", "access"],
    ["usage_limit_reached", "limit"], ["disk quota exceeded", "storage"],
  ]) assert.equal(extraFailure(1, msg), kind, msg);
  assert.equal(extraFailure(0, ""), "output");
  const reader = codexOutputReader();
  reader.line(JSON.stringify({ type: "turn.failed", error: { code: "usage_limit_reached", param: "model" } }));
  assert.equal(extraFailure(1, reader.result().errorText), "limit");
});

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

import { eligibleAccess, isExtra, EXTRA_ID, extraReset, preferredAccess } from "./extra.ts";

test("Parallelplätze akzeptieren nur ganze Zahlen von eins bis sechs", t => {
  const cfg = config(t);
  const read = (maxParallel: unknown) => {
    Object.assign(cfg.access, { extra: { enabled: true, maxParallel } });
    return accessCascade(cfg);
  };
  for (const n of [undefined, 1, 2, 6]) assert.equal(read(n)?.[1].id, EXTRA_ID);
  for (const n of [null, 0, -1, 7, 1.5, "2", true, NaN, Infinity]) assert.throws(() => read(n), /access\.extra\.maxParallel/);
});

test("Parallele Limitmeldungen verkürzen die Sperre nicht, manuelles Freigeben bleibt möglich", t => {
  const cfg = config(t);
  Object.assign(cfg.access, { extra: { enabled: true, maxParallel: 2 } });
  markAccess(cfg, EXTRA_ID, "limit", now, now + 90);
  markAccess(cfg, EXTRA_ID, "limit", now + 1, now + 30);
  assert.equal(accessMarks(cfg, now + 40).get(EXTRA_ID)?.resetAt, now + 90);
  assert.ok(!accessMarks(cfg, now + 90).has(EXTRA_ID));
  markAccess(cfg, EXTRA_ID, null, now + 50);
  assert.ok(!accessMarks(cfg, now + 51).has(EXTRA_ID));
});

test("Zusatzstufe erfordert Freigabe und eindeutige private Antwort für genau das Ziel", async t => {
  const cfg = config(t);
  const repo = "team/project";
  const active = { enabled: true, repos: [repo] };
  const yes = { full_name: repo, private: true, visibility: "private" };
  const list = () => accessCascade(cfg)!;
  assert.deepEqual(list(), order);
  Object.assign(cfg.access, { extra: active });
  const all = list();
  assert.equal(all[1].id, EXTRA_ID);
  assert.equal(preferredAccess(all, "openai")?.id, "openai");
  for (const result of [{}, null, { ...yes, private: "true" }, { ...yes, full_name: "other/project" },
    { ...yes, visibility: "public" }, { ...yes, private: false }, new Error()]) {
    const allowed = await eligibleAccess(all, active, repo, async () => { if (result instanceof Error) throw result; return result; });
    assert.deepEqual(allowed, order);
    assert.equal(chooseAccess(allowed, new Map(), all[1]).entry?.id, order[0].id);
  }
  assert.deepEqual(await eligibleAccess(all, active, repo, async () => yes), all);
  assert.deepEqual(await eligibleAccess(all, active, "team/other", async () => assert.fail()), order);
  active.enabled = false;
  assert.deepEqual(list(), order);
  assert.ok(!preferredAccess(all.filter(isExtra), "openai"));
});

test("Zeitmarke aus Fehlermeldung, andernfalls exakt ein Tag", () => {
  const start = new Date(2026, 11, 31, 21, 0).getTime();
  assert.equal(extraReset("try again at 11:15 PM", start), new Date(2026, 11, 31, 23, 15).getTime());
  assert.equal(extraReset("try again at 01:20", start), new Date(2027, 0, 1, 1, 20).getTime());
  assert.equal(extraReset("resets at 2027-01-03T03:04:00Z", start), Date.parse("2027-01-03T03:04:00Z"));
  assert.equal(extraReset("try again at 2030-01-03T03:04:00Z, request id: test", start), Date.parse("2030-01-03T03:04:00Z"));
  assert.equal(extraReset("try again on January 3rd, 2027 at 4:06 PM.", start), new Date(2027, 0, 3, 16, 6).getTime());
  for (const msg of ["", "resets at 2030-02-31T01:02:00Z", "try again on February 31st, 2027 at 4:06 PM.",
    "resets at 92:00", "401 at 10:00", "resets at 2001-02-01T04:05:00Z"])
    assert.equal(extraReset(msg, start), start + day);
});

test("Zusatzstufe übernimmt nur das bestätigte freigegebene Modell und keine Modellzugänge", t => {
  const cfg = { ...config(t), model: "test", jobTimeoutMinutes: 10,
    openai: { models: ["test-default", "test-selected"], defaultModel: "test-default" } } as Config;
  cfg.access!.extra = { enabled: true, repos: ["a/b"] };
  const entry = accessCascade(cfg)![1];
  const job = { name: "test", repo: "a/b", issue: 1, phase: "build" as const, mode: "new" as const, dir: "d", scen: "s", image: "x" };
  const run = (model: string) => dockerRunArgs(cfg, job, { provider: "openai", model }, {}, entry);
  const { args, processEnv } = run("test-selected");
  assert.deepEqual(processEnv, {});
  assert.ok(args.includes("MODEL=test-selected") && args.includes("FACTORY_EXTRA=1"));
  assert.throws(() => run("override"));
  assert.throws(() => run("--config"));
  assert.ok(args.includes("--user") && Number(args[args.indexOf("--user") + 1]) > 0);
  assert.doesNotMatch(args.join(" "), /API_KEY|OAUTH|override|--cap-add/);
});
