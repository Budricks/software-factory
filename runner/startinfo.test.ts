// Tests für die Startangaben des Runners (runner/startinfo.ts): eigener Code-Stand, Job-Image und Parallelität je Repo.
// Ausführen: node --experimental-strip-types --test runner/startinfo.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startInfo, type StartInfoIo } from "./startinfo.ts";

/** Echtes git (nur für den frisch angelegten Test-Checkout) */
const realGit: StartInfoIo["git"] = (args) => new Promise((resolve, reject) => {
  execFile("git", args, (err, stdout, stderr) => err ? reject(new Error(`git ${args.slice(0, 3).join(" ")}: ${stderr.trim()}`)) : resolve(stdout));
});

/** Docker-Attrappe: liefert eine feste Image-ID */
const IMAGE_ID = "sha256:4f1c2a7e9b3d5c6e8f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f506";
const fakeDocker: StartInfoIo["docker"] = async () => `${IMAGE_ID}\n`;

/** Frischer Test-Checkout mit einem Commit; liefert Ordner und bekannte SHA. */
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), "startinfo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(dir, "datei.txt"), "eins\n");
  git("add", "datei.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "Start");
  return { dir, sha: git("rev-parse", "HEAD") };
}

test("Startangaben nennen die SHA des Checkouts und codeDirty false bei sauberem Stand", async () => {
  const { dir, sha } = checkout();
  const info = await startInfo({ maxParallelPerRepo: 2 }, dir, { git: realGit, docker: fakeDocker });
  assert.equal(info.codeCommit, sha);
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(info.codeDirty, false);
  assert.equal(info.codeInfoError, undefined);
});

test("Ungespeicherte Änderung an einer verfolgten Datei ergibt codeDirty true", async () => {
  const { dir, sha } = checkout();
  writeFileSync(join(dir, "datei.txt"), "geändert\n");
  const info = await startInfo({}, dir, { git: realGit, docker: fakeDocker });
  assert.equal(info.codeCommit, sha);
  assert.equal(info.codeDirty, true);
});

test("Kein Repo: codeCommit und codeDirty null, codeInfoError ohne Pfad, übrige Felder da", async () => {
  const dir = join(tmpdir(), "startinfo-gibt-es-nicht-geheim");
  const info = await startInfo({ maxParallelPerRepo: 3 }, dir, { git: realGit, docker: fakeDocker });
  assert.equal(info.codeCommit, null);
  assert.equal(info.codeDirty, null);
  assert.equal(typeof info.codeInfoError, "string");
  assert.ok(info.codeInfoError!.length > 0 && info.codeInfoError!.length <= 200);
  assert.doesNotMatch(info.codeInfoError!, /startinfo-gibt-es-nicht-geheim/);
  assert.equal(info.maxParallelPerRepo, 3);
});

test("Fehlschlagender git-Aufruf: Fehler ohne Zugangsdaten und Pfade, kein Abbruch", async () => {
  const calls: string[][] = [];
  const failing: StartInfoIo = {
    docker: fakeDocker,
    git: async (args) => {
      calls.push(args);
      throw new Error("git -C /srv/factory: fatal: detected dubious ownership in repository at '/srv/factory' https://x-access-token:ghp_abc123geheim@github.com/o/r.git");
    },
  };
  const info = await startInfo({ maxParallelPerRepo: 1 }, "/srv/factory", failing);
  assert.equal(info.codeCommit, null);
  assert.equal(info.codeDirty, null);
  assert.match(info.codeInfoError!, /dubious ownership/);
  assert.doesNotMatch(info.codeInfoError!, /ghp_abc123geheim|\/srv\/factory|github\.com/);
  assert.equal(info.maxParallelPerRepo, 1);
  // Nur lesende Aufrufe, kein fetch
  for (const a of calls) assert.ok(!a.includes("fetch"));
});

test("Nur lesende git-Aufrufe im Code-Ordner: rev-parse HEAD und status --porcelain", async () => {
  const calls: string[][] = [];
  const io: StartInfoIo = {
    docker: fakeDocker,
    git: async (args) => {
      calls.push(args);
      return args.includes("rev-parse") ? "0123456789abcdef0123456789abcdef01234567\n" : "";
    },
  };
  const info = await startInfo({}, "/code", io);
  assert.deepEqual(calls, [["-C", "/code", "rev-parse", "HEAD"], ["-C", "/code", "status", "--porcelain"]]);
  assert.equal(info.codeCommit, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(info.codeDirty, false);
});

test("maxParallelPerRepo steht mit gesetztem Wert und als null, wenn er in der Config fehlt", async () => {
  const io: StartInfoIo = { docker: fakeDocker, git: async (args) => args.includes("rev-parse") ? "0123456789abcdef0123456789abcdef01234567\n" : "" };
  assert.equal((await startInfo({ maxParallelPerRepo: 2 }, "/code", io)).maxParallelPerRepo, 2);
  const absent = await startInfo({}, "/code", io);
  assert.equal(absent.maxParallelPerRepo, null);
  assert.ok("maxParallelPerRepo" in absent);
});

const fakeGit: StartInfoIo["git"] = async (args) => args.includes("rev-parse") ? "0123456789abcdef0123456789abcdef01234567\n" : "";

test("imageId entspricht exakt der Ausgabe von docker image inspect für cfg.image, genau ein Aufruf", async () => {
  const calls: string[][] = [];
  const io: StartInfoIo = { git: fakeGit, docker: async (args) => { calls.push(args); return `${IMAGE_ID}\n`; } };
  const info = await startInfo({ image: "factory-job:latest", maxParallelPerRepo: 2 }, "/code", io);
  assert.deepEqual(calls, [["image", "inspect", "--format", "{{.Id}}", "factory-job:latest"]]);
  assert.equal(info.imageId, IMAGE_ID);
  assert.equal(info.imageInfoError, undefined);
  assert.equal(info.codeCommit, "0123456789abcdef0123456789abcdef01234567");
});

test("Fehlendes Image: imageId null, imageInfoError ohne Pfade und Zugangsdaten, Code-Felder und maxParallelPerRepo bleiben", async () => {
  const io: StartInfoIo = {
    git: fakeGit,
    docker: async () => { throw new Error("docker image inspect: Error: No such image: factory-job:latest (config /root/.docker/config.json, ghp_abc123geheim)"); },
  };
  const info = await startInfo({ image: "factory-job:latest", maxParallelPerRepo: 3 }, "/code", io);
  assert.equal(info.imageId, null);
  assert.ok("imageId" in info);
  assert.match(info.imageInfoError!, /No such image/);
  assert.doesNotMatch(info.imageInfoError!, /ghp_abc123geheim|\/root\/\.docker/);
  assert.equal(info.codeCommit, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(info.codeDirty, false);
  assert.equal(info.codeInfoError, undefined);
  assert.equal(info.maxParallelPerRepo, 3);
});

test("git scheitert, Docker nicht: imageId kommt trotzdem", async () => {
  const io: StartInfoIo = { git: async () => { throw new Error("fatal: not a git repository"); }, docker: fakeDocker };
  const info = await startInfo({ image: "factory-job:latest" }, "/code", io);
  assert.equal(info.codeCommit, null);
  assert.equal(info.imageId, IMAGE_ID);
  assert.equal(info.imageInfoError, undefined);
});
