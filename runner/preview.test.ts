import { test } from "node:test";
import assert from "node:assert/strict";
import { previewSlots, previewRemovalReason, type PreviewState } from "./preview.ts";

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
