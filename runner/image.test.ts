// Tests für das Job-Image eines Repos (runner/image.ts). Docker und GitHub sind gefälscht, nie echt.
// Ausführen: node --experimental-strip-types --test runner/image.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectImage, type ImageIo } from "./image.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const BASE_DF = "ARG BASE\nFROM $BASE\nRUN echo hallo\n";

/** Gefälschtes Docker/GitHub: ein Basis-Image, optional ein Repo-Dockerfile, gebaute Tags merken. */
function fake(opts: { dockerfile?: { sha: string; content: string }; baseId?: string; existing?: string[] } = {}) {
  const calls: { cmd: string[]; timeoutMs?: number; dockerfile?: string }[] = [];
  const tags = new Set(opts.existing ?? []);
  const state = { baseId: opts.baseId ?? "sha256:aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111" };
  const io: ImageIo = {
    gh: async (args) => {
      calls.push({ cmd: ["gh", ...args] });
      if (args[0] === "api" && args[1].endsWith("/contents/.factory/Dockerfile") && opts.dockerfile) {
        return JSON.stringify({ sha: opts.dockerfile.sha, content: b64(opts.dockerfile.content) });
      }
      throw new Error("gh api: Not Found (HTTP 404)");
    },
    docker: async (args, _env, timeoutMs) => {
      const call: { cmd: string[]; timeoutMs?: number; dockerfile?: string } = { cmd: ["docker", ...args], timeoutMs };
      calls.push(call);
      if (args[0] === "image" && args[1] === "inspect" && args[2] === "base:latest") return state.baseId + "\n";
      if (args[0] === "image" && args[1] === "inspect") { if (tags.has(args[2])) return "[]"; throw new Error("No such image"); }
      if (args[0] === "build") {
        const dir = args[args.length - 1];
        call.dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
        tags.add(args[args.indexOf("-t") + 1]);
        return "sha256:neu\n";
      }
      throw new Error(`unerwartet: ${args.join(" ")}`);
    },
    log: () => {},
  };
  const builds = () => calls.filter((c) => c.cmd[1] === "build");
  return { io, calls, builds, state };
}
const cfg = () => ({ image: "base:latest", dataDir: mkdtempSync(join(tmpdir(), "sf-image-")) });

test("Ohne .factory/Dockerfile läuft der Job auf dem konfigurierten Image, ohne Bau", async () => {
  const f = fake();
  assert.equal(await projectImage(cfg(), "a/b", f.io), "base:latest");
  assert.equal(f.builds().length, 0);
});

test("Projekt-Image: Bau bekommt die ID des Basis-Images als BASE, Dockerfile unverändert, Zeitlimit 45 min", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef0123", content: BASE_DF } });
  const tag = await projectImage(cfg(), "Org/Mein.Repo", f.io);
  assert.equal(tag, "sf-job-org-mein-repo:0123456789ab-aaaaaaaaaaaa");
  const [build] = f.builds();
  assert.ok(build, "es wurde gebaut");
  const args = build.cmd;
  assert.equal(args[args.indexOf("--build-arg") + 1], "BASE=sha256:aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111");
  assert.equal(args[args.indexOf("-t") + 1], tag);
  assert.equal(build.dockerfile, BASE_DF);
  assert.equal(build.timeoutMs, 45 * 60_000);
});

test("Dockerfile mit ${BASE} wird unverändert gebaut", async () => {
  const content = "ARG BASE\nFROM ${BASE}\n";
  const f = fake({ dockerfile: { sha: "fedcba9876543210", content } });
  await projectImage(cfg(), "a/b", f.io);
  assert.equal(f.builds()[0].dockerfile, content);
});

test("Gleiches Dockerfile und gleiche Basis: kein zweiter Bau", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF } });
  const c = cfg();
  const first = await projectImage(c, "a/b", f.io);
  const second = await projectImage(c, "a/b", f.io);
  assert.equal(second, first);
  assert.equal(f.builds().length, 1);
});

test("Vorhandener Tag wird nicht neu gebaut", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: ["sf-job-a-b:0123456789ab-aaaaaaaaaaaa"] });
  assert.equal(await projectImage(cfg(), "a/b", f.io), "sf-job-a-b:0123456789ab-aaaaaaaaaaaa");
  assert.equal(f.builds().length, 0);
});

test("Neues Basis-Image: anderer Tag, Neubau mit der neuen Basis-ID als BASE", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF } });
  const c = cfg();
  const old = await projectImage(c, "a/b", f.io);
  f.state.baseId = "sha256:bbbbbbbbbbbb2222222222222222222222222222222222222222222222222222";
  const neu = await projectImage(c, "a/b", f.io);
  assert.notEqual(neu, old);
  assert.equal(neu, "sf-job-a-b:0123456789ab-bbbbbbbbbbbb");
  const builds = f.builds();
  assert.equal(builds.length, 2);
  const args = builds[1].cmd;
  assert.equal(args[args.indexOf("--build-arg") + 1], `BASE=${f.state.baseId}`);
  assert.equal(args[args.indexOf("-t") + 1], neu);
});
