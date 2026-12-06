// Konfigurierbare Grenzen eines OpenAI-Laufs (#7): Validierung und Weitergabe an den Job.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { limitsEnv, validateOpenaiLimits } from "./limits.ts";
import { dockerRunArgs } from "./main.ts";

test("Grenzen: gültige Werte und fehlende Angabe sind in Ordnung", () => {
  assert.equal(validateOpenaiLimits(undefined, 90), null);
  assert.equal(validateOpenaiLimits({ maxSteps: 50, maxDurationMinutes: 60, toolTimeoutMinutes: 5, maxToolOutputChars: 10000, maxTotalTokens: 1000000, maxRetries: 0 }, 90), null);
});

test("Grenzen: keine Ganzzahl, ≤ 0, Text, unbekannter Schlüssel → Fehler", () => {
  for (const bad of [{ maxSteps: 0 }, { maxSteps: -1 }, { maxSteps: 1.5 }, { maxSteps: "10" }, { maxRetries: -1 }, { maxSchritte: 3 }, [], "x"]) {
    assert.ok(validateOpenaiLimits(bad, 90), JSON.stringify(bad));
  }
  assert.match(validateOpenaiLimits({ maxSteps: "10; rm -rf /" }, 90) ?? "", /maxSteps/);
});

test("Grenzen: Gesamtlaufzeit muss unter jobTimeoutMinutes liegen (auch der Standardwert)", () => {
  assert.match(validateOpenaiLimits({ maxDurationMinutes: 90 }, 90) ?? "", /jobTimeoutMinutes/);
  assert.match(validateOpenaiLimits({}, 60) ?? "", /80 Minuten/);
  assert.equal(validateOpenaiLimits({ maxDurationMinutes: 50 }, 60), null);
  assert.ok(validateOpenaiLimits({ maxDurationMinutes: 10, toolTimeoutMinutes: 20 }, 60));
});

test("OPENAI_LIMITS: nur gesetzte Grenzen, ohne Angabe nichts", () => {
  assert.equal(limitsEnv(undefined), null);
  assert.equal(limitsEnv({}), null);
  assert.equal(limitsEnv({ maxSteps: 5, maxRetries: 0 }), '{"maxSteps":5,"maxRetries":0}');
});

const keyFile = () => { const f = join(mkdtempSync(join(tmpdir(), "sf-limits-")), "k"); writeFileSync(f, "sk-test-synthetisch"); chmodSync(f, 0o600); return f; };
const job = { name: "sf-a-b-7", repo: "a/b", issue: 7, phase: "build" as const, mode: "new" as const, dir: "/d", scen: "/s", image: "img" };
const base = (openai: object) => ({ model: "opus", workflow: "pocock", containerMemory: "3g", jobTimeoutMinutes: 90, openaiKeyFile: keyFile(),
  openai: { models: ["m"], defaultModel: "m", ...openai } }) as any;

test("OpenAI-Job bekommt OPENAI_LIMITS als nicht-geheime Variable; ungültige Grenzen → kein Start", () => {
  const { args } = dockerRunArgs(base({ limits: { maxSteps: 7, maxDurationMinutes: 30 } }), job, { provider: "openai", model: "m" }, {});
  assert.ok(args.includes('OPENAI_LIMITS={"maxSteps":7,"maxDurationMinutes":30}'));
  const none = dockerRunArgs(base({}), job, { provider: "openai", model: "m" }, {});
  assert.ok(!none.args.some((a) => a.startsWith("OPENAI_LIMITS")));
  assert.throws(() => dockerRunArgs(base({ limits: { maxSteps: 0 } }), job, { provider: "openai", model: "m" }, {}), /maxSteps/);
  // Claude-Job: nie
  const claude = dockerRunArgs(base({ limits: { maxSteps: 7 } }), job, { provider: "claude" }, { CLAUDE_CODE_OAUTH_TOKEN: "t" });
  assert.ok(!claude.args.some((a) => a.includes("OPENAI")));
});

test("Testschalter OPENAI_WORKER_TEST_MODE setzt der Runner nie (auch nicht aus seiner eigenen Umgebung)", () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "t", OPENAI_WORKER_TEST_MODE: "1", OPENAI_BASE_URL: "http://127.0.0.1:1" };
  for (const sel of [{ provider: "openai" as const, model: "m" }, { provider: "claude" as const }]) {
    for (const phase of ["check", "build", "accept"] as const) {
      const { args, processEnv } = dockerRunArgs(base({ limits: { maxSteps: 3 } }), { ...job, phase }, sel, env);
      assert.ok(!args.some((a) => a.includes("OPENAI_WORKER_TEST_MODE") || a.includes("OPENAI_BASE_URL")), `${sel.provider}/${phase}`);
      assert.ok(!("OPENAI_WORKER_TEST_MODE" in processEnv) && !("OPENAI_BASE_URL" in processEnv));
    }
  }
});
