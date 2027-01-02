// #220: beide Entscheidungen am vollständigen Patch, einschließlich der Nachbesserung.
import test from "node:test";
import assert from "node:assert/strict";
import { buildPatchFilter } from "./patch-filter.ts";

function fixture(source: string) {
  const rows = source.trimEnd().split("\n");
  const next = rows.join("\n") + "\n";
  return {
    patch: ["diff --git a/example.py b/example.py", "new file mode 100644", "--- /dev/null",
      "+++ b/example.py", `@@ -0,0 +1,${rows.length} @@`, ...rows.map(row => "+" + row), ""].join("\n"),
    files: new Map([["example.py", { old: null, next }]]),
  };
}

const examples = [
  "def ordered(rows):\n    return sorted(rows, key=lambda entry: entry.rank)",
  "def ranking(row):\n    return row.rank\nselected = max(rows, key=ranking)",
  "def lookup(rows, weights):\n    return sorted(rows, key=weights.get)",
  "def submit(case_number):\n    return record(case_key=case_number)",
  "def report(summary):\n    return record(verpasste_termine=summary.count)",
];
for (const [i, source] of examples.entries()) {
  test(`#220 Python-Ausdruck ohne Wert, Fall ${i + 1}`, () => {
    const {patch, files} = fixture(source);
    const filter = buildPatchFilter("", []);
    assert.equal(filter.correction(patch, files), undefined);
    assert.equal(filter.blocked(patch, files), false);
    assert.deepEqual(filter.findings, []);
  });
}

test("#220 Zweifelsfälle, zusätzliche Treffer und unbekannte Dateistände bleiben gesperrt", () => {
  const synthetic = "pruefdaten-" + "x".repeat(12);
  for (const [source, secrets] of [
    [examples[0] + '\ncredential = "' + synthetic + '"', []],
    [examples[0], ["entry.rank"]],
    ['record(case_key=unknown_reference)', []],
    ['def report():\n    return record(case_key="' + synthetic + '")', []],
    ['selected = sorted(rows, key=lambda row: "' + synthetic + '")', []],
    ['message = """sorted(rows, key=lambda row: row.rank)"""', []],
  ] as const) {
    const {patch, files} = fixture(source);
    assert.ok(buildPatchFilter("", [...secrets]).blocked(patch, files));
  }
  const {patch} = fixture(examples[0]);
  assert.ok(buildPatchFilter("", []).blocked(patch, new Map()));
});

test("#220 Korrektur merkt nur den tatsächlichen Verdacht für den Folgepatch", () => {
  const synthetic = "pruefdaten-" + "q".repeat(15);
  const first = fixture(examples[0] + '\ncredential = "' + synthetic + '"');
  const filter = buildPatchFilter("", []);
  assert.ok(filter.correction(first.patch, first.files));
  assert.equal(filter.findings.length, 1);
  const fixed = fixture(examples[0]);
  assert.equal(filter.blocked(fixed.patch, fixed.files), false);
  const repeated = fixture(examples[0] + '\nmessage = "' + synthetic + '"');
  assert.ok(filter.blocked(repeated.patch, repeated.files));
});
