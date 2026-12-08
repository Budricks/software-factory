// Schneller Test für den Belastungsnachbau: Kurzlauf mit 2 parallelen Jobs und winziger Last.
// Ausführen: node --experimental-strip-types --test scripts/

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "load-test.ts");

test("Kurzlauf mit 2 Plätzen schreibt maschinenlesbare Messwerte und hält die Limits ein", () => {
  const dir = mkdtempSync(join(tmpdir(), "load-test-"));
  try {
    const out = join(dir, "result.json");
    execFileSync(process.execPath, ["--experimental-strip-types", script, "--levels", "2", "--workload", "tiny", "--out", out],
      { stdio: "pipe", timeout: 60_000 });
    const result = JSON.parse(readFileSync(out, "utf8"));

    assert.equal(typeof result.environment.nproc, "number");
    assert.ok(result.environment.memTotalBytes > 0);
    assert.equal(result.levels.length, 1);
    const level = result.levels[0];
    assert.equal(level.slots, 2);
    // Doppelt so viele Jobs wie Plätze: der Planer muss nachrücken lassen.
    assert.equal(level.jobs.total, 4);
    assert.equal(level.jobs.completed, 4);
    assert.equal(level.jobs.failed, 0);
    assert.equal(level.jobs.oomKills, 0);
    // Vergabe über den Planer: nie mehr als die Plätze, nie mehr als 2 je Repo.
    assert.equal(level.scheduler.maxConcurrent, 2);
    assert.ok(level.scheduler.maxConcurrentPerRepo <= 2);
    assert.ok(Number.isInteger(level.scheduler.waitingObservations["next-round"]));
    if (level.processes.pidsMax !== null) assert.ok(level.processes.cgroupPeakTasks >= level.processes.peak);
    // Unteragenten-Stellvertreter liefen tatsächlich als eigene Prozesse.
    assert.ok(level.processes.peak >= 2 + 2 * level.workload.subAgents);
    assert.ok(level.memory.peakTreeRssBytes > 0);
    assert.ok(level.memory.avgTreeRssBytes > 0 && level.memory.avgTreeRssBytes <= level.memory.peakTreeRssBytes);
    assert.ok(level.cpu.jobCpuSeconds > 0);
    assert.ok(level.runtime.wallSeconds > 0 && level.runtime.jobsPerMinute > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
