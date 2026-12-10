import { test } from "node:test";
import assert from "node:assert/strict";
import {
  countPreviewExit, previewGaveUpText, previewPhase, previewRecordFor, previewRemovalReason, previewSlots, type PreviewState,
} from "./preview.ts";

const now = Date.parse("2026-12-07T07:00:00Z");
const initial: PreviewState = { sha: "abc", slot: 1, running: false, status: "exited", finishedAt: new Date(now).toISOString() };

test("Drei beendete Previews blockieren kein anderes Repo; laufende und noch nicht beendete Container behalten ihren Slot", () => {
  assert.deepEqual(previewSlots([initial, { ...initial, slot: 2 }, { ...initial, slot: 3 }]), []);
  assert.deepEqual(previewSlots([
    initial, { ...initial, slot: 2, status: "running", running: true },
    { ...initial, slot: 3, status: "created" },
  ]), [2, 3]);
  // Der alte Beleg für Slot 1 und sein neuer Besitzer dürfen keine doppelte Proxy-Route ergeben.
  assert.deepEqual(previewSlots([initial, { ...initial, status: "running", running: true }]), [1]);
});

test("Beendeter gleicher SHA bleibt 30 Minuten zur Diagnose erhalten, dann ist ein neuer Versuch möglich", () => {
  assert.equal(previewRemovalReason(initial, "abc", now), undefined);
  assert.equal(previewRemovalReason(initial, "abc", now + 30 * 60_000 - 1), undefined);
  assert.equal(previewRemovalReason(initial, "abc", now + 30 * 60_000), "abgestürzt");
  assert.equal(previewRemovalReason({ ...initial, finishedAt: "ungültig" }, "abc", now), "abgestürzt");
});

test("Neuer SHA und geschlossener PR umgehen die Wartefrist, laufender gleicher SHA bleibt unangetastet", () => {
  assert.equal(previewRemovalReason(initial, "def", now), "neuer Stand");
  assert.equal(previewRemovalReason(initial, undefined, now), "kein offener PR");
  assert.equal(previewRemovalReason({ ...initial, status: "running", running: true }, "abc", now + 60 * 60_000), undefined);
});

// ---------- Versuchsgrenze je PR-Head-SHA (#45) ----------

const pr = { number: 156, sha: "abc" };
const crash = (id: string, exitCode = 1, oomKilled = false) => ({ id, exitCode, oomKilled });

test("Jeder beendete Container zählt genau einmal; nach dem zweiten wird genau einmal aufgegeben", () => {
  let step = countPreviewExit(previewRecordFor(undefined, pr), crash("c1"));
  assert.equal(step.gaveUpNow, false);
  step = countPreviewExit(step.record, crash("c1")); // derselbe Container im nächsten Abgleich
  assert.deepEqual(step.record.counted, ["c1"]);
  assert.equal(step.gaveUpNow, false);
  step = countPreviewExit(step.record, crash("c2", 137, true));
  assert.equal(step.gaveUpNow, true);
  assert.equal(step.record.gaveUp, true);
  assert.deepEqual(step.record.last, { exitCode: 137, oomKilled: true });
  const given = step.record;
  step = countPreviewExit(given, crash("c2", 137, true));
  assert.equal(step.gaveUpNow, false);
  assert.deepEqual(step.record, given);
});

test("Gespeicherter Zustand gilt nur für dieselbe PR-Nummer und denselben SHA", () => {
  const stored = JSON.parse(JSON.stringify({ pr: 156, sha: "abc", counted: ["c1", "c2"], gaveUp: true, last: { exitCode: 1, oomKilled: false } }));
  assert.deepEqual(previewRecordFor(undefined, pr), { pr: 156, sha: "abc", counted: [], gaveUp: false });
  assert.equal(previewRecordFor(stored, pr).gaveUp, true);
  assert.deepEqual(previewRecordFor(stored, { number: 156, sha: "def" }), { pr: 156, sha: "def", counted: [], gaveUp: false });
  assert.deepEqual(previewRecordFor(stored, { number: 157, sha: "abc" }), { pr: 157, sha: "abc", counted: [], gaveUp: false });
  assert.deepEqual(previewRecordFor({ pr: 156, sha: "abc", counted: "kaputt" }, pr), { pr: 156, sha: "abc", counted: [], gaveUp: false });
});

test("Aufgeben-Text nennt Exitcode, Versuche und nur bestimmbare Phase, keine Logs", () => {
  const base = { pr: 156, sha: "abc", counted: ["c1", "c2"], gaveUp: true };
  assert.equal(previewGaveUpText({ ...base, last: { exitCode: 254, oomKilled: false } }),
    "Vorschau konnte nicht starten (Exitcode 254, nach 2 Versuchen). Kein weiterer Versuch bis zum nächsten Commit.");
  assert.equal(previewGaveUpText({ ...base, last: { exitCode: 137, oomKilled: true, phase: "Installation" } }),
    "Vorschau konnte nicht starten (Exitcode 137, Speichergrenze erreicht, Phase: Installation, nach 2 Versuchen). " +
    "Kein weiterer Versuch bis zum nächsten Commit.");
});

test("Phasenmarke wird nur aus bekannten Werten gelesen", () => {
  assert.equal(previewPhase("install\n"), "Installation");
  assert.equal(previewPhase("start"), "Start");
  assert.equal(previewPhase("beliebiger Inhalt"), undefined);
  assert.equal(previewPhase(null), undefined);
});
