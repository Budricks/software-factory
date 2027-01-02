// Technische Prüftore für OpenAI-Läufe (#11): Spec unverändert, kein Merge/Auto-Merge, kein Push auf den Standardzweig.

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGuards, hashText } from "./guard.ts";

const start = { issueBodyHash: hashText("Spec v1"), defaultBranch: "main", defaultSha: "a".repeat(40) };
const ok = { issueBody: "Spec v1", defaultSha: "a".repeat(40), pr: { mergedAt: null, autoMergeRequest: null } };

test("Alles unverändert: kein Verstoß (auch ohne Pull Request)", () => {
  assert.equal(checkGuards(start, ok), null);
  assert.equal(checkGuards(start, { ...ok, pr: null }), null);
});

test("Geänderter Issue-Text wird erkannt", () => {
  assert.match(checkGuards(start, { ...ok, issueBody: "Spec v2" }) ?? "", /Issue-Text/);
});

test("Push auf den Standardzweig wird erkannt", () => {
  assert.match(checkGuards(start, { ...ok, defaultSha: "b".repeat(40) }) ?? "", /Standardzweig `main`.*aaaaaaa.*bbbbbbb/);
});

test("Stapelbasis geändert oder nicht ermittelbar: Prüftor verletzt", () => {
  const stack = { ...start, baseBranch: "factory/8", baseSha: "c".repeat(40) };
  assert.equal(checkGuards(stack, { ...ok, baseSha: stack.baseSha }), null);
  assert.match(checkGuards(stack, { ...ok, baseSha: "d".repeat(40) })!, /Basiszweig `factory\/8`/);
  assert.match(checkGuards(stack, ok)!, /Basiszweig/);
});

test("#215 Standardzweig wechselt: nur Läufe mit betroffener Basis scheitern", () => {
  const changed = { ...ok, defaultSha: "b".repeat(40), baseSha: "c".repeat(40) };
  const predecessor = { ...start, baseBranch: "factory/439", baseSha: changed.baseSha };
  assert.equal(checkGuards(predecessor, changed), null);
  assert.match(checkGuards({ ...start, baseBranch: "main", baseSha: start.defaultSha }, changed)!, /Standardzweig/);
  assert.match(checkGuards(predecessor, { ...changed, baseSha: "d".repeat(40) })!, /Basiszweig/);
  assert.match(checkGuards(predecessor, { ...changed, baseSha: undefined })!, /Basiszweig/);
  assert.match(checkGuards(predecessor, { ...changed, pr: { mergedAt: "heute", autoMergeRequest: null } })!, /gemergt/);
});

test("Merge und Auto-Merge werden erkannt; mehrere Verstöße in einer Meldung", () => {
  assert.match(checkGuards(start, { ...ok, pr: { mergedAt: "2026-12-06T10:00:00Z", autoMergeRequest: null } }) ?? "", /gemergt/);
  const both = checkGuards(start, { ...ok, issueBody: "x", pr: { mergedAt: null, autoMergeRequest: { mergeMethod: "SQUASH" } } }) ?? "";
  assert.match(both, /Auto-Merge/);
  assert.match(both, /Issue-Text/);
  assert.match(both, /nicht?s wurde automatisch zurückgedreht/i);
});
