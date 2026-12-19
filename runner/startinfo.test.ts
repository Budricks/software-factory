// Tests für die Startangaben des Runners (runner/startinfo.ts): eigener Code-Stand, Job-Image und Parallelität je Repo.
// Ausführen: node --experimental-strip-types --test runner/startinfo.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { revisionWarning, startInfo, type StartInfoIo } from "./startinfo.ts";

/** Echtes git (nur für den frisch angelegten Test-Checkout) */
const realGit: StartInfoIo["git"] = (args) => new Promise((resolve, reject) => {
  execFile("git", args, (err, stdout, stderr) => err ? reject(new Error(`git ${args.slice(0, 3).join(" ")}: ${stderr.trim()}`)) : resolve(stdout));
});

/** Docker-Attrappe: liefert eine feste Image-ID */
const IMAGE_ID = "sha256:4f1c2a7e9b3d5c6e8f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f506";
const fakeDocker: StartInfoIo["docker"] = async () => `${IMAGE_ID}\n`;

/** Format der einen docker-Abfrage: Image-ID und Revisions-Label, durch Leerzeichen getrennt */
const IMAGE_FORMAT = '{{.Id}} {{with .Config.Labels}}{{index . "org.opencontainers.image.revision"}}{{end}}';

/** git-Attrappe: sauberer Checkout auf Commit SHA */
const SHA = "0123456789abcdef0123456789abcdef01234567";
const fakeGit: StartInfoIo["git"] = async (args) => args.includes("rev-parse") ? `${SHA}\n` : "";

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

test("Nur lesende git-Aufrufe im Code-Ordner ohne optionale Sperren: rev-parse HEAD und status --porcelain", async () => {
  const calls: string[][] = [];
  const io: StartInfoIo = {
    docker: fakeDocker,
    git: async (args) => {
      calls.push(args);
      return fakeGit(args);
    },
  };
  const info = await startInfo({}, "/code", io);
  assert.deepEqual(calls, [
    ["-c", "safe.directory=/code", "--no-optional-locks", "-C", "/code", "rev-parse", "HEAD"],
    ["-c", "safe.directory=/code", "--no-optional-locks", "-C", "/code", "status", "--porcelain"],
  ]);
  assert.equal(info.codeCommit, SHA);
  assert.equal(info.codeDirty, false);
});

test("Läufer als root: beide git-Aufrufe tragen -c safe.directory mit exakt der normalisierten Repo-Wurzel, nie *", async () => {
  const calls: string[][] = [];
  const io: StartInfoIo = { docker: fakeDocker, git: async (args) => { calls.push(args); return fakeGit(args); } };
  // Aufrufer übergibt z. B. `<wurzel>/runner/..`: safe.directory greift nur mit der normalisierten Wurzel
  await startInfo({}, "/srv/factory/runner/..", io);
  assert.equal(calls.length, 2);
  for (const a of calls) {
    const i = a.indexOf("-c");
    assert.ok(i >= 0, `kein -c in ${a.join(" ")}`);
    assert.equal(a[i + 1], "safe.directory=/srv/factory");
    assert.equal(a.filter((x) => x.startsWith("safe.directory=")).length, 1);
    assert.ok(a.includes("--no-optional-locks"));
    assert.ok(!a.includes("config"));
    assert.ok(!a.some((x) => x.includes("safe.directory=*")));
  }
});

test("Fremder Eigentümer (GIT_TEST_ASSUME_DIFFERENT_OWNER=1): codeCommit und codeDirty bleiben lesbar", async () => {
  const { dir, sha } = checkout();
  writeFileSync(join(dir, "datei.txt"), "geändert\n");
  const foreignGit: StartInfoIo["git"] = (args) => new Promise((resolve, reject) => {
    execFile("git", args, { env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } },
      (err, stdout, stderr) => err ? reject(new Error(stderr.trim())) : resolve(stdout));
  });
  // Ohne safe.directory verweigert git hier das Lesen (Gegenprobe, dass die Simulation greift)
  await assert.rejects(foreignGit(["-C", dir, "rev-parse", "HEAD"]), /dubious ownership/);
  const info = await startInfo({}, join(dir, "unterordner", ".."), { git: foreignGit, docker: fakeDocker });
  assert.equal(info.codeInfoError, undefined);
  assert.equal(info.codeCommit, sha);
  assert.equal(info.codeDirty, true);
});

test("Checkout über einen Symlink-Pfad: safe.directory nennt den echten Pfad, Herkunft bleibt lesbar", async () => {
  const { dir, sha } = checkout();
  const link = join(mkdtempSync(join(tmpdir(), "startinfo-link-")), "checkout");
  symlinkSync(dir, link);
  const calls: string[][] = [];
  const foreignGit: StartInfoIo["git"] = (args) => new Promise((resolve, reject) => {
    calls.push(args);
    execFile("git", args, { env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } },
      (err, stdout, stderr) => err ? reject(new Error(stderr.trim())) : resolve(stdout));
  });
  const info = await startInfo({}, link, { git: foreignGit, docker: fakeDocker });
  assert.equal(info.codeInfoError, undefined);
  assert.equal(info.codeCommit, sha);
  for (const a of calls) assert.ok(!a.includes(`safe.directory=${link}`));
});

test("maxParallelPerRepo steht mit gesetztem Wert und als null, wenn er in der Config fehlt", async () => {
  const io: StartInfoIo = { docker: fakeDocker, git: fakeGit };
  assert.equal((await startInfo({ maxParallelPerRepo: 2 }, "/code", io)).maxParallelPerRepo, 2);
  const absent = await startInfo({}, "/code", io);
  assert.equal(absent.maxParallelPerRepo, null);
  assert.ok("maxParallelPerRepo" in absent);
});

test("imageId entspricht exakt der Ausgabe von docker image inspect für cfg.image, genau ein Aufruf", async () => {
  const calls: string[][] = [];
  const io: StartInfoIo = { git: fakeGit, docker: async (args) => { calls.push(args); return `${IMAGE_ID}\n`; } };
  const info = await startInfo({ image: "factory-job:latest", maxParallelPerRepo: 2 }, "/code", io);
  assert.deepEqual(calls, [["image", "inspect", "--format", IMAGE_FORMAT, "factory-job:latest"]]);
  assert.equal(info.imageId, IMAGE_ID);
  assert.equal(info.imageInfoError, undefined);
  assert.equal(info.codeCommit, SHA);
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
  assert.equal(info.codeCommit, SHA);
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

test("Unverfolgte neue Datei ergibt codeDirty true", async () => {
  const { dir } = checkout();
  writeFileSync(join(dir, "neu.txt"), "neu\n");
  const info = await startInfo({}, dir, { git: realGit, docker: fakeDocker });
  assert.equal(info.codeDirty, true);
});

test("Fehlergrund schwärzt Zugangsdaten nach den gemeinsamen Mustern (Schlüssel=Wert, Bearer-JWT)", async () => {
  const failWith = (message: string): StartInfoIo => ({
    git: fakeGit,
    docker: async () => { throw new Error(message); },
  });
  const keyed = await startInfo({ image: "x" }, "/code", failWith("Fehler beim Abruf: token=abc123secret abgelehnt"));
  assert.match(keyed.imageInfoError!, /Fehler beim Abruf/);
  assert.doesNotMatch(keyed.imageInfoError!, /abc123secret/);
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123ghi";
  const bearer = await startInfo({ image: "x" }, "/code", failWith(`denied: Authorization: Bearer ${jwt}`));
  assert.match(bearer.imageInfoError!, /denied/);
  assert.doesNotMatch(bearer.imageInfoError!, /eyJhbGciOiJIUzI1NiJ9|abcDEF123ghi/);
});

// --- imageRevision und runner:warning (#120) ---

const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
/** Docker-Attrappe mit Revisions-Label `label` (wie docker es nach dem Format ausgibt) */
const dockerWithLabel = (label: string): StartInfoIo["docker"] => async () => `${IMAGE_ID} ${label}\n`;
const WARN_SATZ = "Job-Image stammt aus einem anderen Stand als der Runner-Code";

test("Image-Revision gleich Code-Commit: imageRevision gesetzt, keine Warnung", async () => {
  const info = await startInfo({ image: "factory-job:latest" }, "/code", { git: fakeGit, docker: dockerWithLabel(SHA) });
  assert.equal(info.imageRevision, SHA);
  assert.equal(info.imageId, IMAGE_ID);
  assert.equal(revisionWarning(info), null);
});

test("Image-Revision verschieden vom Code-Commit: runner:warning mit beiden SHAs und dem festen Satz", async () => {
  const info = await startInfo({ image: "factory-job:latest" }, "/code", { git: fakeGit, docker: dockerWithLabel(OTHER) });
  assert.equal(info.imageRevision, OTHER);
  assert.equal(info.imageId, IMAGE_ID);
  assert.deepEqual(revisionWarning(info), { warning: WARN_SATZ, codeCommit: SHA, imageRevision: OTHER });
});

test("Image-Revision unbekannt: Feld steht, keine Warnung", async () => {
  const info = await startInfo({ image: "factory-job:latest" }, "/code", { git: fakeGit, docker: dockerWithLabel("unbekannt") });
  assert.equal(info.imageRevision, "unbekannt");
  assert.equal(revisionWarning(info), null);
});

test("Label fehlt (leer oder <no value>): imageRevision null, imageId bleibt, keine Warnung", async () => {
  for (const label of ["", "<no value>"]) {
    const info = await startInfo({ image: "factory-job:latest" }, "/code", { git: fakeGit, docker: dockerWithLabel(label) });
    assert.equal(info.imageRevision, null, `Label ${JSON.stringify(label)}`);
    assert.ok("imageRevision" in info);
    assert.equal(info.imageId, IMAGE_ID);
    assert.equal(revisionWarning(info), null);
  }
});

test("Image nicht lesbar oder Code-Commit null: keine Warnung, imageRevision null bzw. gesetzt", async () => {
  const noImage = await startInfo({ image: "x" }, "/code", { git: fakeGit, docker: async () => { throw new Error("No such image: x"); } });
  assert.equal(noImage.imageRevision, null);
  assert.ok("imageRevision" in noImage);
  assert.equal(revisionWarning(noImage), null);
  const noCode = await startInfo({ image: "x" }, "/code", { git: async () => { throw new Error("fatal: not a git repository"); }, docker: dockerWithLabel(OTHER) });
  assert.equal(noCode.codeCommit, null);
  assert.equal(noCode.imageRevision, OTHER);
  assert.equal(revisionWarning(noCode), null);
});

test("revisionWarning: unbekannt/leer/null auf einer Seite ergibt nie eine Warnung", () => {
  for (const imageRevision of ["unbekannt", "", "<no value>", null]) {
    assert.equal(revisionWarning({ codeCommit: SHA, imageRevision }), null, String(imageRevision));
  }
  assert.equal(revisionWarning({ codeCommit: null, imageRevision: OTHER }), null);
});
