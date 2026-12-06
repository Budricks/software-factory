// Tests für den fairen Planer (rein, ohne Docker/GitHub).
// Ausführen: node --experimental-strip-types --test runner/

import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, type Candidate, type PlanInput } from "./scheduler.ts";

const cand = (repo: string, issue: number): Candidate => ({ repo, issue });
const input = (extra: Partial<PlanInput<Candidate>>): PlanInput<Candidate> => ({
  repos: ["a/a", "b/b", "c/c"], candidates: [], running: [], maxParallel: 2, ...extra,
});
const started = (p: { start: Candidate[] }) => p.start.map((c) => `${c.repo}#${c.issue}`);

test("Nur ein Repo mit Aufgaben nutzt freie Plätze bis zu seinem Projektlimit", () => {
  const p = plan(input({
    maxParallel: 8, maxParallelPerRepo: 2,
    candidates: [cand("a/a", 1), cand("a/a", 2), cand("a/a", 3), cand("a/a", 4)],
  }));
  assert.deepEqual(started(p), ["a/a#1", "a/a#2"]);
  assert.deepEqual(p.waiting.map((w) => [w.candidate.issue, w.reason]), [[3, "repo-limit"], [4, "repo-limit"]]);
});

test("Ein wartendes Repo ohne laufenden Job bekommt den Platz vor einem bereits bedienten Repo", () => {
  const p = plan(input({
    maxParallel: 3,
    running: [{ repo: "a/a", issue: 1 }],
    candidates: [cand("a/a", 2), cand("a/a", 3), cand("c/c", 9)],
  }));
  assert.deepEqual(started(p), ["c/c#9", "a/a#2"]);
  assert.deepEqual(p.waiting.map((w) => [w.candidate.issue, w.reason]), [[3, "global-limit"]]);
});

/**
 * Durchläufe nachstellen: a/a bekommt ständig neue Aufgaben, b/b und c/c haben je eine wartende Aufgabe.
 * Pro Durchlauf endet genau ein laufender Job (der älteste), es wird also nur ein Platz frei.
 * Liefert den Durchlauf, in dem b/b bzw. c/c zum ersten Mal gestartet wurde.
 */
function simulate(maxParallel: number, rounds: number) {
  let running: { repo: string; issue: number }[] = [];
  const lastStarted: Record<string, string> = {};
  const waiting = new Map([["b/b", 20], ["c/c", 30]]);
  const firstStart: Record<string, number> = {};
  let next = 100;
  for (let round = 1; round <= rounds; round++) {
    if (running.length >= maxParallel) running = running.slice(1);
    const candidates = [cand("a/a", next++), cand("a/a", next++),
      ...[...waiting].map(([repo, issue]) => cand(repo, issue))];
    const p = plan(input({ maxParallel, running, candidates, lastStarted }));
    for (const c of p.start) {
      running.push(c);
      lastStarted[c.repo] = new Date(Date.UTC(2026, 0, 1, 0, 0, round)).toISOString();
      if (waiting.delete(c.repo)) firstStart[c.repo] = round;
    }
  }
  return firstStart;
}

test("Kein Verhungern: frühes Repo mit ständig neuen Aufgaben, pro Durchlauf wird nur ein Platz frei", () => {
  // Erst laufen alle Plätze voll (bis zu maxParallel Durchläufe), danach kommt jedes wartende Repo
  // spätestens nach so vielen frei werdenden Plätzen dran, wie es Repos gibt.
  for (const maxParallel of [1, 2, 3, 8]) {
    const first = simulate(maxParallel, 20);
    assert.ok(first["b/b"] && first["b/b"] <= maxParallel + 3, `b/b bei maxParallel ${maxParallel}: ${first["b/b"]}`);
    assert.ok(first["c/c"] && first["c/c"] <= maxParallel + 3, `c/c bei maxParallel ${maxParallel}: ${first["c/c"]}`);
  }
});

test("Bei Gleichstand kommt das am längsten nicht bediente Repo zuerst, nicht das erste der Config", () => {
  const p = plan(input({
    maxParallel: 1,
    candidates: [cand("a/a", 1), cand("b/b", 2), cand("c/c", 3)],
    lastStarted: { "a/a": "2026-12-01T10:00:00.000Z", "c/c": "2026-12-01T09:00:00.000Z" },
  }));
  assert.deepEqual(started(p), ["b/b#2"]); // nie bedient
  const q = plan(input({
    maxParallel: 1,
    candidates: [cand("a/a", 1), cand("c/c", 3)],
    lastStarted: { "a/a": "2026-12-01T10:00:00.000Z", "c/c": "2026-12-01T09:00:00.000Z" },
  }));
  assert.deepEqual(started(q), ["c/c#3"]);
});

test("Zielprofil 8 global / 2 je Repo: beide Limits gelten gleichzeitig", () => {
  const many = (repo: string, from: number) => [0, 1, 2, 3].map((i) => cand(repo, from + i));
  const repos = ["a/a", "b/b", "c/c", "d/d", "e/e"];
  const p = plan(input({
    repos, maxParallel: 8, maxParallelPerRepo: 2,
    running: [{ repo: "a/a", issue: 1 }, { repo: "a/a", issue: 2 }, { repo: "b/b", issue: 3 }],
    candidates: [...many("a/a", 10), ...many("b/b", 20), ...many("c/c", 30), ...many("d/d", 40), ...many("e/e", 50)],
  }));
  assert.equal(p.start.length, 5); // 8 - 3 laufende
  const total = new Map<string, number>([["a/a", 2], ["b/b", 1]]);
  for (const c of p.start) total.set(c.repo, (total.get(c.repo) ?? 0) + 1);
  for (const [repo, n] of total) assert.ok(n <= 2, `${repo}: ${n}`);
  assert.equal(total.get("a/a"), 2); // a/a bekommt nichts dazu
  assert.ok(p.waiting.filter((w) => w.candidate.repo === "a/a").every((w) => w.reason === "repo-limit"));
  assert.equal(p.start.length + p.waiting.length, 20); // jeder Kandidat taucht genau einmal auf
});

test("Ohne Projektlimit nutzt ein einzelnes Repo alle globalen Plätze (bisheriges Verhalten)", () => {
  const p = plan(input({ maxParallel: 2, candidates: [cand("a/a", 1), cand("a/a", 2), cand("a/a", 3)] }));
  assert.deepEqual(started(p), ["a/a#1", "a/a#2"]);
  assert.deepEqual(p.waiting.map((w) => w.reason), ["global-limit"]);
});

test("Gesenkte Limits: mehr laufende Jobs als erlaubt startet nichts Neues, auch nicht durch Improve", () => {
  const running = [1, 2, 3, 4, 5].map((issue) => ({ repo: issue <= 3 ? "a/a" : "b/b", issue }));
  const p = plan(input({ maxParallel: 2, running, candidates: [cand("c/c", 9)] }));
  assert.deepEqual(p.start, []);
  assert.deepEqual(p.waiting.map((w) => w.reason), ["global-limit"]);
  const q = plan(input({ maxParallel: 8, maxParallelPerRepo: 2, running, candidates: [cand("a/a", 9), cand("c/c", 8)] }));
  assert.deepEqual(started(q), ["c/c#8"]);
  const r = plan(input({ maxParallel: 2, otherBusy: 1, running: [{ repo: "a/a", issue: 1 }], candidates: [cand("b/b", 9)] }));
  assert.deepEqual(r.start, []); // laufendes Improve belegt einen globalen Platz
});
