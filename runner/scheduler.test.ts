// Tests für den fairen Planer (rein, ohne Docker/GitHub).
// Ausführen: node --experimental-strip-types --test runner/

import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, trackWaiting, type Candidate, type JobKind, type PlanInput } from "./scheduler.ts";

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
  assert.deepEqual(p.waiting.map((w) => [w.candidate.issue, w.reason]), [[3, "next-round"]]);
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
  assert.deepEqual(p.waiting.map((w) => w.reason), ["next-round"]);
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

// ---------- Priorität und Alterung (Ticket #15) ----------

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const job = (repo: string, issue: number, kind: JobKind, waitingSinceMin: number) =>
  ({ repo, issue, kind, waitingSince: at(waitingSinceMin) });

test("Priorität: im selben Repo kommt eine Abnahme vor einer gleich lange wartenden neuen Prüfung mit kleinerer Nummer", () => {
  const p = plan(input({ maxParallel: 1, now: at(10),
    candidates: [job("a/a", 1, "check", 0), job("a/a", 5, "accept", 0)] }));
  assert.deepEqual(started(p), ["a/a#5"]);
});

/**
 * Ein Repo, ein Platz, alle 30 Minuten endet der laufende Job und der Platz wird neu vergeben.
 * `arrivals(round)` liefert die in diesem Durchlauf neu nachrückenden Aufträge (wartend ab jetzt).
 * Liefert je Issue den Durchlauf seines Starts.
 */
function simulateKinds(initial: ReturnType<typeof job>[], arrivals: (round: number, next: () => number) => [JobKind][], rounds: number) {
  let queue = [...initial];
  const startedIn: Record<number, number> = {};
  let n = 1000;
  for (let round = 1; round <= rounds; round++) {
    const minute = round * 30;
    for (const [kind] of arrivals(round, () => n++)) queue.push(job("a/a", n++, kind, minute));
    const p = plan(input({ maxParallel: 1, now: at(minute), candidates: queue }));
    for (const c of p.start) { startedIn[c.issue] = round; queue = queue.filter((q) => q !== c); }
  }
  return startedIn;
}

test("Alterung: Abnahme und Rückläufer verhungern nicht, wenn ständig neue Prüfungen nachrücken", () => {
  // Vor ihnen warten schon drei ältere neue Prüfungen (kleinere Nummern), pro Durchlauf kommen zwei weitere dazu
  const startedIn = simulateKinds(
    [job("a/a", 1, "check", -60), job("a/a", 2, "check", -60), job("a/a", 3, "check", -60),
      job("a/a", 10, "accept", 0), job("a/a", 11, "rework", 0)],
    () => [["check"], ["check"]], 20);
  assert.deepEqual([startedIn[10], startedIn[11]], [1, 2]); // laufende Arbeit wird zuerst abgeschlossen
});

test("Alterung: neue Prüfung kommt spätestens nach 4 Stunden Wartezeit dran, auch wenn ständig Abnahmen und Bauaufträge nachrücken", () => {
  const startedIn = simulateKinds([job("a/a", 1, "check", 0)], () => [["accept"], ["build"]], 30);
  // Neue Abnahmen haben 240 Minuten Vorsprung: ab Minute 240 ist die Prüfung älter als jeder Neuzugang.
  // Ältere Abnahmen aus der Warteschlange dürfen noch vorher, also Start spätestens ein paar Durchläufe nach Minute 240.
  assert.ok(startedIn[1], "Prüfung startet überhaupt");
  assert.ok(startedIn[1] * 30 >= 240, `nicht vor Ablauf des Vorsprungs (Minute ${startedIn[1] * 30})`);
  assert.ok(startedIn[1] * 30 <= 240 + 30, `spätestens einen Durchlauf nach 4 Stunden (Minute ${startedIn[1] * 30})`);
});

test("Wartezeit: bleibt über Durchläufe (und Neustarts) erhalten, solange Art gleich bleibt; Phasenwechsel ordnet neu ein", () => {
  // Durchlauf 1: Issue 5 wird als neue Prüfung entdeckt
  let w = trackWaiting({}, [{ repo: "a/a", issue: 5, kind: "check" }], at(0), ["a/a"]);
  assert.deepEqual(w, { "a/a#5": { kind: "check", since: at(0) } });
  // Neustart: der Zustand kommt aus der Datei, die Wartezeit läuft weiter
  w = trackWaiting(JSON.parse(JSON.stringify(w)), [{ repo: "a/a", issue: 5, kind: "check" }], at(90), ["a/a"]);
  assert.equal(w["a/a#5"].since, at(0));
  // Prüfung lief und hat freigegeben → jetzt Bau: neue Art, Wartezeit beginnt mit der neuen Phase
  w = trackWaiting(w, [{ repo: "a/a", issue: 5, kind: "build" }], at(200), ["a/a"]);
  assert.deepEqual(w["a/a#5"], { kind: "build", since: at(200) });
  // Nach dem Wechsel wird mit der Regel der neuen Art eingeordnet: Bau (60 min Vorsprung) vor einer 30 min älteren Prüfung
  const p = plan(input({ maxParallel: 1, now: at(210), candidates: [
    { repo: "a/a", issue: 1, kind: "check" as JobKind, waitingSince: at(170) },
    { repo: "a/a", issue: 5, kind: "build" as JobKind, waitingSince: w["a/a#5"].since }] }));
  assert.deepEqual(started(p), ["a/a#5"]);
  // Abnahme → Rückläufer: wieder neue Art, gleiche Stufe (240 min), Einordnung ab dem Wechsel
  w = trackWaiting({ "a/a#5": { kind: "accept", since: at(0) } }, [{ repo: "a/a", issue: 5, kind: "rework" }], at(300), ["a/a"]);
  assert.deepEqual(w["a/a#5"], { kind: "rework", since: at(300) });
});

test("Wartezeit: Aufträge, die keine Kandidaten mehr sind, fallen heraus; Repos ohne Antwort (Fehler) bleiben unangetastet", () => {
  const prev = { "a/a#1": { kind: "check" as JobKind, since: at(0) }, "b/b#2": { kind: "build" as JobKind, since: at(0) } };
  const w = trackWaiting(prev, [], at(60), ["a/a"]); // b/b ist in diesem Durchlauf fehlgeschlagen
  assert.deepEqual(w, { "b/b#2": prev["b/b#2"] });
});

test("Improve: bekommt nur einen Platz, der nach allen regulären Aufträgen frei bleibt", () => {
  // Zwei freie Plätze, ein Kandidat → ein Platz bleibt für Improve
  assert.equal(plan(input({ maxParallel: 2, candidates: [cand("a/a", 1)] })).spare, 1);
  // Alle Plätze an reguläre Aufträge vergeben → nichts für Improve
  assert.equal(plan(input({ maxParallel: 2, candidates: [cand("a/a", 1), cand("b/b", 2), cand("c/c", 3)] })).spare, 0);
  // Ein Kandidat wartet nur am Projektlimit: der freie Platz bleibt trotzdem für ihn reserviert, kein Improve
  const repoLimited = plan(input({ maxParallel: 3, maxParallelPerRepo: 1, running: [{ repo: "a/a", issue: 1 }],
    candidates: [cand("a/a", 2)] }));
  assert.deepEqual(repoLimited.waiting.map((w) => w.reason), ["repo-limit"]);
  assert.equal(repoLimited.spare, 0);
  // Ein laufendes Improve belegt einen globalen Platz: für reguläre Aufträge und für ein zweites Improve
  const busy = plan(input({ maxParallel: 2, otherBusy: 1, candidates: [cand("a/a", 1), cand("b/b", 2)] }));
  assert.deepEqual(started(busy), ["a/a#1"]);
  assert.equal(busy.spare, 0);
  // Gesenktes Limit (mehr laufend als erlaubt): nie negativ
  assert.equal(plan(input({ maxParallel: 1, running: [{ repo: "a/a", issue: 1 }, { repo: "b/b", issue: 2 }] })).spare, 0);
});

// ---------- Wartegründe (siehe docs/scheduler.md, „Wartegründe“) ----------

const reasons = (p: { waiting: { candidate: Candidate; reason: string }[] }) =>
  Object.fromEntries(p.waiting.map((w) => [`${w.candidate.repo}#${w.candidate.issue}`, w.reason]));

test("Wartegrund: genau ein Grund je nicht gestartetem Kandidaten – globales Limit, Projektlimit, nächste Runde, Abhängigkeit/Antwort", () => {
  // Alle Plätze schon vor der Vergabe belegt → globales Limit (bzw. Projektlimit, wenn das Repo selbst voll ist)
  const full = plan(input({
    maxParallel: 2, maxParallelPerRepo: 1, running: [{ repo: "a/a", issue: 1 }, { repo: "b/b", issue: 2 }],
    candidates: [cand("a/a", 3), cand("c/c", 4)],
  }));
  assert.deepEqual(started(full), []);
  assert.deepEqual(reasons(full), { "a/a#3": "repo-limit", "c/c#4": "global-limit" });

  // Plätze waren frei, gingen aber fair an andere → nächste faire Runde; ein blockierter Auftrag meldet seine Abhängigkeit.
  const round = plan(input({
    maxParallel: 3, running: [{ repo: "a/a", issue: 1 }],
    candidates: [cand("a/a", 2), cand("a/a", 3), cand("c/c", 9)],
    blocked: [{ candidate: cand("b/b", 5), reason: "dependency" }],
  }));
  assert.deepEqual(started(round), ["c/c#9", "a/a#2"]);
  assert.deepEqual(reasons(round), { "a/a#3": "next-round", "b/b#5": "dependency" });
  assert.equal(round.waiting.length, 2, "kein Kandidat doppelt");
});

test("Wartegründe Abhängigkeit und Rückfrage: starten nie und beeinflussen weder Platzvergabe noch Improve", () => {
  const ready = input({ maxParallel: 4, candidates: [cand("b/b", 2)] });
  const p = plan({ ...ready, blocked: [
    { candidate: cand("a/a", 1), reason: "dependency" },
    { candidate: cand("b/b", 1), reason: "question" },
  ] });
  const baseline = plan(ready);
  assert.deepEqual(started(p), ["b/b#2"]);
  assert.deepEqual(p.start, baseline.start);
  assert.deepEqual(reasons(p), { "a/a#1": "dependency", "b/b#1": "question" });
  assert.equal(p.spare, baseline.spare);
  assert.equal(p.spare, 3);
});

test("Anbieter bleiben unberührt: der Planer reicht Kandidaten unverändert durch und wählt, ändert oder ergänzt keinen Anbieter", () => {
  // Kandidaten mit Feldern, wie sie eine Anbieterwahl (#3) anhängen könnte; eingefroren, damit jede Änderung wirft.
  type WithProvider = Candidate & { provider: string; budget: { maxRuns: number } };
  const mk = (repo: string, issue: number, provider: string): WithProvider =>
    Object.freeze({ repo, issue, provider, budget: Object.freeze({ maxRuns: 3 }) });
  const candidates = [mk("a/a", 1, "anthropic"), mk("a/a", 2, "openai"), mk("a/a", 3, "anthropic"), mk("b/b", 4, "openai")];
  const before = structuredClone(candidates);

  // Zielprofil 8/2: mehr Plätze ändern nichts an Anbieter oder Budget
  const p = plan({ repos: ["a/a", "b/b"], candidates, running: [], maxParallel: 8, maxParallelPerRepo: 2 });

  assert.deepEqual(candidates, before, "Eingaben unverändert");
  const out = [...p.start, ...p.waiting.map((w) => w.candidate)];
  assert.equal(out.length, candidates.length, "kein Kandidat erfunden oder verloren");
  for (const c of out) assert.ok(candidates.includes(c), `${c.repo}#${c.issue} ist dasselbe Objekt wie übergeben`);
  assert.deepEqual(p.start.map((c) => [c.issue, c.provider]), [[1, "anthropic"], [4, "openai"], [2, "openai"]]);
  assert.deepEqual(p.waiting.map((w) => [w.candidate.issue, w.candidate.provider, w.reason]), [[3, "anthropic", "repo-limit"]]);
});

test("Planer hängt an keinem Anbieter-, Budget- oder Limitmodul der Anbieterwahl", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./scheduler.ts", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^\s*import\b[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.deepEqual(imports, [], "scheduler.ts bleibt rein und importiert nichts");
});
