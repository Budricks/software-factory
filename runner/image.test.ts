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
  const logs: { event: string; data: Record<string, unknown> }[] = [];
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
      if (args[0] === "tag") { tags.add(args[2]); return ""; }
      if (args[0] === "build") {
        const dir = args[args.length - 1];
        call.dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
        tags.add(args[args.indexOf("-t") + 1]);
        return "sha256:neu\n";
      }
      throw new Error(`unerwartet: ${args.join(" ")}`);
    },
    log: (event, data) => { logs.push({ event, data }); },
  };
  const builds = () => calls.filter((c) => c.cmd[1] === "build");
  return { io, calls, builds, state, logs };
}
const cfg = () => ({ image: "base:latest", dataDir: mkdtempSync(join(tmpdir(), "sf-image-")) });

test("Ohne .factory/Dockerfile läuft der Job auf dem konfigurierten Image, ohne Bau", async () => {
  const f = fake();
  assert.equal(await projectImage(cfg(), "a/b", f.io), "base:latest");
  assert.equal(f.builds().length, 0);
});

test("Projekt-Image: Basis per ID an einen lokalen Tag gebunden und als BASE übergeben, Dockerfile unverändert, Zeitlimit 45 min", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef0123", content: BASE_DF } });
  const tag = await projectImage(cfg(), "Org/Mein.Repo", f.io);
  assert.equal(tag, "sf-job-org-mein-repo:0123456789ab-aaaaaaaaaaaa");
  const [build] = f.builds();
  assert.ok(build, "es wurde gebaut");
  const args = build.cmd;
  // BuildKit nimmt "FROM sha256:<id>" nicht zuverlässig an: die geprüfte ID bekommt vorher einen eigenen Tag
  const tagCall = f.calls.find((c) => c.cmd[1] === "tag");
  assert.deepEqual(tagCall?.cmd, ["docker", "tag", "sha256:aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111", "sf-base:aaaaaaaaaaaa"]);
  assert.ok(f.calls.indexOf(tagCall!) < f.calls.indexOf(build), "Tag vor dem Bau");
  assert.equal(args[args.indexOf("--build-arg") + 1], "BASE=sf-base:aaaaaaaaaaaa");
  assert.deepEqual(f.logs.map((l) => l.event), ["image:building", "image:built"], "keine Warnung");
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

test("Neues Basis-Image: anderer Tag, Neubau auf der neuen Basis-ID", async () => {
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
  assert.equal(args[args.indexOf("--build-arg") + 1], "BASE=sf-base:bbbbbbbbbbbb");
  assert.ok(f.calls.some((c) => c.cmd.join(" ") === `docker tag ${f.state.baseId} sf-base:bbbbbbbbbbbb`));
  assert.equal(args[args.indexOf("-t") + 1], neu);
});

/** Baut das Dockerfile für Repo a/b und liefert den gebauten Text samt Log. */
async function buildOf(content: string) {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content } });
  const tag = await projectImage(cfg(), "Budricks/hausverwaltung", f.io);
  const builds = f.builds();
  assert.equal(builds.length, 1, "genau ein Bau");
  const args = builds[0].cmd;
  return { tag, dockerfile: builds[0].dockerfile, baseArg: args[args.indexOf("--build-arg") + 1], f };
}
const warnings = (f: ReturnType<typeof fake>) => f.logs.filter((l) => l.event === "image:from-ersetzt");

test("Festes FROM software-factory-job:latest wird auf die Basis umgeschrieben und im Log gemeldet", async () => {
  const { tag, dockerfile, f } = await buildOf("FROM software-factory-job:latest\nUSER root\nRUN apt-get update\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nUSER root\nRUN apt-get update\n");
  // Tag-Bindung unverändert: Dockerfile-SHA und Basis-ID
  assert.equal(tag, "sf-job-budricks-hausverwaltung:0123456789ab-aaaaaaaaaaaa");
  const [w] = warnings(f);
  assert.ok(w, "Meldung im Log");
  assert.equal(w.data.repo, "Budricks/hausverwaltung");
  assert.equal(w.data.alt, "software-factory-job:latest");
  assert.equal(w.data.basis, "base:latest (sf-base:aaaaaaaaaaaa)");
  assert.match(String(w.data.hinweis), /ARG BASE/);
  assert.match(String(w.data.hinweis), /FROM \$BASE/);
});

test("Festes FROM auf einen anderen Namen (node:20) wird genauso umgeschrieben und gemeldet", async () => {
  const { dockerfile, f } = await buildOf("FROM node:20\nRUN npm -v\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN npm -v\n");
  assert.equal(warnings(f)[0]?.data.alt, "node:20");
});

test("Umschreiben: Kommentare, Parser-Direktiven, kleines from, --platform, Fortsetzungszeile und Stufenname", async () => {
  const content = "# syntax=docker/dockerfile:1\n# Projekt-Image\nfrom --platform=linux/amd64 \\\n  node:20 AS app\nRUN echo FROM x \\\n  FROM y\n";
  const { dockerfile, f } = await buildOf(content);
  assert.equal(dockerfile, "# syntax=docker/dockerfile:1\n# Projekt-Image\nFROM sf-base:aaaaaaaaaaaa AS app\nRUN echo FROM x \\\n  FROM y\n");
  assert.equal(warnings(f)[0]?.data.alt, "node:20");
});

test("FROM $BASE ohne vorheriges ARG BASE wird ebenfalls auf die Basis umgeschrieben", async () => {
  const { dockerfile, f } = await buildOf("FROM $BASE\nRUN true\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN true\n");
  assert.equal(warnings(f).length, 1);
});

test("ARG BASE mit Kommentar und Direktive davor, FROM ${BASE} AS app: unverändert, keine Warnung", async () => {
  const content = "# syntax=docker/dockerfile:1\n# Basis kommt vom Runner\nARG BASE\nFROM ${BASE} AS app\nRUN true\n";
  const { dockerfile, baseArg, f } = await buildOf(content);
  assert.equal(dockerfile, content);
  assert.equal(baseArg, "BASE=sf-base:aaaaaaaaaaaa");
  assert.equal(warnings(f).length, 0);
});

/** Erwartet die Ablehnung: klare Meldung mit Repo und erwarteter Form, kein Tag, kein Bau. */
async function assertRejected(content: string, reason: RegExp) {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content } });
  await assert.rejects(projectImage(cfg(), "Budricks/hausverwaltung", f.io), (e: Error) => {
    assert.match(e.message, /Budricks\/hausverwaltung/);
    assert.match(e.message, /ARG BASE/);
    assert.match(e.message, /FROM \$BASE/);
    assert.match(e.message, reason);
    return true;
  });
  assert.equal(f.builds().length, 0, "kein Bau");
  assert.equal(f.calls.filter((c) => c.cmd[1] === "tag").length, 0, "kein Tag");
}

test("Mehrstufiges Dockerfile wird mit klarer Meldung abgelehnt, kein Bau", async () => {
  await assertRejected("FROM node:20 AS bau\nRUN npm ci\nFROM software-factory-job:latest\nCOPY --from=bau /app /app\n", /2 FROM-Zeilen \(mehrstufig\)/);
});

test("Auch ARG BASE / FROM $BASE mit zweiter Stufe wird abgelehnt", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN true\nfrom node:20\n", /mehrstufig/);
});

test("Dockerfile ohne FROM (auch nur auskommentiert oder leer) wird abgelehnt, kein Bau", async () => {
  await assertRejected("# FROM node:20\nRUN echo hallo\n", /keine FROM-Zeile/);
  await assertRejected("", /keine FROM-Zeile/);
});

test("Unlesbares Dockerfile (FROM ohne Image, Binärinhalt) wird abgelehnt, kein Bau", async () => {
  await assertRejected("FROM\nRUN true\n", /nicht lesbare FROM-Zeile/);
  await assertRejected("FROM node:20 extra wort\n", /nicht lesbare FROM-Zeile/);
  await assertRejected("FROM node:20\n\0\0", /keine lesbare Textdatei/);
});

test("FROM im Heredoc-Inhalt zählt nicht als zweite Stufe", async () => {
  const { dockerfile } = await buildOf("FROM node:20\nRUN <<EOF\nFROM etwas\nEOF\nRUN true\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN <<EOF\nFROM etwas\nEOF\nRUN true\n");
});

test("Parser-Direktive escape=` für Fortsetzungszeilen wird beachtet", async () => {
  const { dockerfile } = await buildOf("# escape=`\nFROM `\n  node:20\nRUN echo a `\n  b\n");
  assert.equal(dockerfile, "# escape=`\nFROM sf-base:aaaaaaaaaaaa\nRUN echo a `\n  b\n");
});
