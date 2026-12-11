// Fälle für Nachweis 3 (#71): Läufer-Prüftore Verify-SHA und Wiederholungssperre.
//
// Diese Datei wird NICHT direkt ausgeführt. scripts/laeufer-pruefung.ts hängt sie an eine Kopie von
// runner/main.test.ts aus genau dem geprüften Commit (8c8ad1b) an und nutzt dessen Testgerüst
// (finishRun, world, calls, headSha, acceptance …). Jeder Fall läuft einzeln in einem eigenen Prozess.
// Ein Pflicht-Negativfall ist nur grün, wenn das Prüftor ablehnt bzw. sperrt; lässt es durch, schlägt die
// Zusicherung fehl und der Fall wird rot.

const nachweis3Verify = (sha: string) => JSON.stringify({ sha, ok: true, results: [{ name: "lint", exit: 0 }] });
const nachweis3Bau = { "status.json": '{"status":"accepting","pr":"https://x/pull/1"}', "claude.jsonl": result() };
const nachweis3Abnahme = (verifySha: string) => finishRun("accept", { "status.json": JSON.stringify(acceptReport),
  "claude.jsonl": result(), "verify.json": JSON.stringify({ ...acceptVerify, sha: verifySha }) }, 0, undefined, { container: { acceptance } });
const nachweis3Veroeffentlicht = () => calls.some((x) => x.cmd.includes("factory:review") || x.stdin?.includes("Abnahme bestanden"));

test("Nachweis 3 / Verify-SHA / positiv: Bau-Nachweis auf dem gepushten Head wird angenommen", async () => {
  const r = await finishRun("build", { ...nachweis3Bau, "verify.json": nachweis3Verify(headSha) });
  assert.equal(r.metric.status, "accepting");
  assert.equal(r.failedComment, "");
});

test("Nachweis 3 / Verify-SHA / Pflicht-Negativfall: falscher SHA im Bau-Nachweis wird abgelehnt", async () => {
  const falsch = "b".repeat(40);
  assert.notEqual(falsch, headSha);
  const r = await finishRun("build", { ...nachweis3Bau, "verify.json": nachweis3Verify(falsch) });
  assert.equal(r.metric.status, "failed");
  assert.match(r.failedComment, /gepusht ist aber/);
});

test("Nachweis 3 / Verify-SHA / positiv: Abnahme-Nachweis auf dem erwarteten PR-Head wird angenommen", async () => {
  const r = await nachweis3Abnahme(acceptance.sha);
  assert.equal(r.metric.status, "review");
  assert.ok(nachweis3Veroeffentlicht());
});

test("Nachweis 3 / Verify-SHA / Pflicht-Negativfall: falscher SHA im Abnahme-Nachweis wird abgelehnt", async () => {
  const r = await nachweis3Abnahme("b".repeat(40));
  assert.equal(r.metric.status, "failed");
  assert.ok(!nachweis3Veroeffentlicht());
});

test("Nachweis 3 / Wiederholungssperre / positiv: ein verlorener Lauf wird einmal neu gestartet", async () => {
  const s = world({ "a/b": [{ number: 7, status: "working" }] }, [], { maxParallel: 2 });
  await s.ticks();
  assert.deepEqual(s.w.starts, ["a/b#7"]);
  assert.deepEqual(s.running(), ["a/b#7"]);
});

test("Nachweis 3 / Wiederholungssperre / Pflicht-Negativfall: wiederholter verlorener Lauf wird gesperrt", async () => {
  const s = world({ "a/b": [{ number: 7, status: "working" }] }, [], { maxParallel: 2 });
  await s.ticks();
  s.containers.delete(s.name({ repo: "a/b", issue: 7 })); // erneut verloren
  await s.ticks();
  await s.ticks();
  assert.deepEqual(s.w.starts, ["a/b#7"], "kein zweiter automatischer Start");
  assert.equal(s.issues["a/b"][0].status, "failed");
});

function nachweis3Abnahmesperre() {
  const comments: any[] = [c("alex", "<!-- software-factory:accepting:build -->\nBau fertig")];
  const i = { number: 7, status: "accepting", comments };
  const s = world({ "a/b": [i] }, [], { allowedUsers: ["wartung"] });
  const abfragen = () => calls.filter(({ cmd }) => cmd.slice(0, 3).join(" ") === "gh pr list" && cmd.includes("open")).length;
  return { s, comments, abfragen };
}

test("Nachweis 3 / Wiederholungssperre / Pflicht-Negativfall: wiederholter Abnahmestart ohne neue Freigabe bleibt gesperrt", async () => {
  const { s, comments, abfragen } = nachweis3Abnahmesperre();
  s.w.prLookupError = true;
  s.w.failFailurePublication = true; // Label bleibt auf „accepting“: Nur die lokale Sperre verhindert den Neustart
  await s.ticks();
  assert.equal(abfragen(), 1);
  s.w.prLookupError = false; // GitHub wieder gesund: trotzdem kein automatischer neuer Start
  s.w.failFailurePublication = false;
  comments.push({ ...c("fremd", "Unberechtigter Neustart"), createdAt: new Date(Date.now() + 1000).toISOString() });
  await s.ticks();
  await s.ticks();
  assert.equal(abfragen(), 0, "keine erneute PR-Abfrage");
  assert.deepEqual(s.w.starts, [], "kein Start ohne berechtigte Freigabe");
});

test("Nachweis 3 / Wiederholungssperre / positiv: nach berechtigter Freigabe startet die Abnahme erneut", async () => {
  const { s, comments, abfragen } = nachweis3Abnahmesperre();
  s.w.prLookupError = true;
  await s.ticks();
  s.w.prLookupError = false;
  comments.push({ ...c("wartung", "Abnahme erneut freigegeben"), createdAt: new Date(Date.now() + 2000).toISOString() });
  await s.ticks();
  assert.equal(abfragen(), 1);
  assert.deepEqual(s.w.starts, ["a/b#7"]);
});
