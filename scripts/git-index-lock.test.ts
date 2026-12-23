import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Ursachennachstellung für #156, kein Test einer Reparatur: nur echtes Git in einem Wegwerf-Repo.
test("SIGKILL im Smudge-Filter eines Abnahme-Resets lässt die Indexsperre zurück", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "factory-index-lock-"));
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const lock = join(cwd, ".git", "index.lock");
  const branch = "factory/156";
  const target = `origin/${branch}`;
  const reset = ["reset", "--quiet", "--hard", target];
  const checkout = ["checkout", "--quiet", "-B", branch, target];
  const git = (args: string[], code = 0) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 10_000 });
    assert.ifError(r.error);
    assert.equal(r.status, code, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stderr;
  };
  const expectBlocked = () => {
    assert.match(git(checkout, 128), /\.git\/index\.lock.*File exists/);
  };
  try {
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Factory-Test"]);
    git(["config", "user.email", "factory@example.invalid"]);
    writeFileSync(join(cwd, ".gitattributes"), "tracked.txt filter=locktest\n");
    const tracked = join(cwd, "tracked.txt");
    writeFileSync(tracked, "Version im Index\n");
    git(["add", "."]);
    git(["commit", "-qm", "Teststand"]);
    git(["update-ref", `refs/remotes/${target}`, "HEAD"]);

    // Normaler Reset und anschließender Checkout funktionieren ohne zurückgelassene Sperre.
    git(["config", "filter.locktest.smudge", "cat"]);
    writeFileSync(tracked, "Geänderte Datei\n");
    git(reset);
    assert.equal(existsSync(lock), false);
    git(checkout);

    // Der Filter meldet seinen Eintritt und wartet an einer FIFO ohne Schreiber. So kommt
    // SIGKILL erst an, wenn der echte Git-Prozess im Reset bereits die Sperre hält.
    const fifo = spawnSync("mkfifo", ["smudge.fifo"], { cwd, env, encoding: "utf8", timeout: 10_000 });
    assert.ifError(fifo.error);
    assert.equal(fifo.status, 0, fifo.stderr);
    git(["config", "filter.locktest.smudge", "echo smudge-bereit >&2; exec cat < smudge.fifo"]);
    writeFileSync(tracked, "Wieder eine geänderte Datei\n");
    const child = spawn("git", reset, { cwd, env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
    const closed = once(child, "close");
    let stderr = "";
    const ready = new Promise<void>((resolve) => {
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
        if (stderr.includes("smudge-bereit\n")) resolve();
      });
    });
    const killGroup = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
    };
    const timer = setTimeout(killGroup, 10_000);
    try {
      await Promise.race([ready, closed.then(() => {
        assert.fail(`Reset endete vor dem Smudge-Haltepunkt: ${stderr}`);
      })]);
      const active = statSync(lock);
      assert.equal(active.size, 0);
      expectBlocked();
      assert.equal(statSync(lock).ino, active.ino, "die aktive Sperre bleibt dieselbe Datei");

      // Eigene Prozessgruppe beenden, damit auch der wartende Filter nicht weiterläuft.
      killGroup();
      assert.deepEqual(await closed, [null, "SIGKILL"]);
      const orphan = statSync(lock);
      assert.equal(orphan.ino, active.ino);
      assert.equal(orphan.size, 0);
      expectBlocked();
    } finally {
      clearTimeout(timer);
      if (child.pid && child.exitCode === null && child.signalCode === null) killGroup();
      await closed;
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
