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
  "def submit(row):\n    case_number = row.id, day(), sequence()\n    return record(case_key=case_number)",
  "def report(summary):\n    return record(verpasste_termine=summary.count)",
];
for (const [i, source] of examples.entries()) {
  test(`#220 Python-Ausdruck ohne Wert, Fall ${i + 1}`, async () => {
    const {patch, files} = fixture(source);
    const filter = buildPatchFilter("", []);
    await filter.prepare(patch, files);
    assert.equal(filter.correction(patch), undefined);
    assert.equal(filter.blocked(patch), false);
    assert.deepEqual(filter.findings, []);
  });
}

test("#220 Zweifelsfälle, zusätzliche Treffer und unbekannte Dateistände bleiben gesperrt", async () => {
  const synthetic = "pruefdaten-" + "x".repeat(12);
  for (const [source, secrets] of [
    [examples[0] + '\ncredential = "' + synthetic + '"', []],
    [examples[0], ["entry.rank"]],
    ['record(case_key=unknown_reference)', []],
    ['case_number = "' + synthetic + '"\nrecord(case_key=case_number)', []],
    ['x = max(rows, key=ranking)\ndef ranking(row):\n    return row.rank', []],
    ['scores = [max(rows, key=ranking) for rows in batches]\ndef ranking(row):\n    return row.rank', []],
    ['def metric(row):\n    return max(row, key=lambda entry: (entry, unknown_reference))', []],
    ['def report():\n    return record(case_key="' + synthetic + '")', []],
    ['selected = sorted(rows, key=lambda row: "' + synthetic + '")', []],
    ['message = """sorted(rows, key=lambda row: row.rank)"""', []],
  ] as const) {
    const {patch, files} = fixture(source);
    const filter = buildPatchFilter("", [...secrets]);
    await filter.prepare(patch, files);
    assert.ok(filter.blocked(patch));
  }
  const {patch} = fixture(examples[0]);
  assert.ok(buildPatchFilter("", []).blocked(patch));
});

test("#220 Korrektur merkt nur den tatsächlichen Verdacht für den Folgepatch", async () => {
  const synthetic = "pruefdaten-" + "q".repeat(15);
  const first = fixture(examples[0] + '\ncredential = "' + synthetic + '"');
  const filter = buildPatchFilter("", []);
  await filter.prepare(first.patch, first.files);
  assert.ok(filter.correction(first.patch));
  assert.equal(filter.findings.length, 1);
  const fixed = fixture(examples[0]);
  await filter.prepare(fixed.patch, fixed.files);
  assert.equal(filter.blocked(fixed.patch), false);
  const repeated = fixture(examples[0] + '\nmessage = "' + synthetic + '"');
  await filter.prepare(repeated.patch, repeated.files);
  assert.ok(filter.blocked(repeated.patch));
});
