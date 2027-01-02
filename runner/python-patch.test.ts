// #220: beide Entscheidungen am vollständigen Patch, einschließlich der Nachbesserung.
import test from "node:test";
import assert from "node:assert/strict";
import { buildPatchFilter } from "./patch-filter.ts";
import { pythonKeyCandidates } from "./python-key.ts";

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
  "def ranking(row):\n    return row.rank\ndef select(rows):\n    return max(rows, key=ranking)",
  "def lookup(rows, weights):\n    return sorted(rows, key=weights.get)",
  "def submit(case_number):\n    return record(case_key=case_number)",
  "def submit(row):\n    case_number = row.id, row.day, row.sequence\n    return record(case_key=case_number)",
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

const marker = "synthetisch" + "x".repeat(16);
for (const [label, source] of Object.entries({
  Textindex: `sorted(rows, key=lambda row: row["${marker}"])`,
  Zahlindex: "sorted(rows, key=lambda row: row[12345678])",
  Aufruf: `case_number = make("${marker}")\nrecord(case_key=case_number)`,
  Schleife: `for case_number in ["${marker}"]:\n    record(case_key=case_number)`,
  Zuordnung: `case_number = {"id": "${marker}"}\nrecord(case_key=case_number)`,
  Verschachtelung: "case_number = make(wrap([12345678]))\nrecord(case_key=case_number)",
  Bezug: "def submit(row):\n    case_number = row.id, day(12345678), sequence()\n    record(case_key=case_number)",
  Attribut: "case_number = make(12345678).id\nrecord(case_key=case_number)",
  Funktion: "def ranking(row):\n    return row[12345678]\nsorted(rows, key=ranking)",
  Alias: "def submit(row):\n    row.id = 12345678\n    record(case_key=row.id)",
  AliasSchreibzugriff: "def submit(row):\n    other = row\n    other.id = 12345678\n    record(case_key=row.id)",
  Mutation: "def submit(row):\n    setattr(row, 'id', 12345678)\n    record(case_key=row.id)",
  AliasSchleife: "def submit(row):\n    for item in [row]: item.id = 12345678\n    record(case_key=row.id)",
  UnbelegteListe: "sorted(rows, key=lambda entry: entry.rank)",
  Sortierliste: "rows = [12345678]\nsorted(rows, key=lambda entry: entry)",
  Nebeneingang: "rows = [12345678]\ndef submit(row):\n    record(rows, case_key=row.id)",
  ZweiteBindung: "def submit(row):\n    case_number = row.id\n    other = case_number\n    other.id = 12345678\n    record(case_key=case_number)",
  Mehrfach: "def submit(row):\n    case_number = row.id\n    case_number = make(12345678)\n    record(case_key=case_number)",
  UnbekannteAufrufe: "def submit(row):\n    case_number = row.id, day(), sequence()\n    return record(case_key=case_number)",
  Parameter: `def submit(case_number):\n    record(case_key=case_number)\nsubmit("${marker}")`,
  Indirekt: `def submit(case_number):\n    record(case_key=case_number)\ncall = submit\ncall("${marker}")`,
  Aufrufliste: `sorted(["${marker}"], key=lambda entry: entry.rank)`,
  Bedingt: "def submit(row):\n    if ready: case_number = row.id\n    record(case_key=case_number)",
  Entfernt: "def submit(case_number):\n    del case_number\n    record(case_key=case_number)",
  Import: "def submit(case_number):\n    import math as case_number\n    record(case_key=case_number)",
  Schatten: "def submit(sorted, rows):\n    return sorted(rows, key=lambda entry: entry.rank)",
  Unklar: "def submit(data):\n    for case_number in data:\n        record(case_key=case_number)",
  Konstruktor: "class Entry:\n    def __init__(self, number): record(case_key=number)\nEntry(12345678)",
  Empfaenger: "class Entry:\n    def __init__(this): this.number = 12345678\n    def report(this): return record(case_key=this.number)",
  Aufrufobjekt: "class Entry:\n    def __call__(self, number): record(case_key=number)\nEntry()(12345678)",
  EmpfaengerListe: "class Queue:\n    rows = [12345678]\n    def ordered(self): return sorted(self.rows, key=lambda entry: entry.rank)",
  TieferIndex: "def ordered(rows): return sorted(rows, key=lambda entry: entry.items[12345678].rank)",
  AufrufInListe: "def report(row):\n    number = [convert([12345678])][row.index]\n    record(case_key=number)",
})) {
  test(`#220 Sperrprobe ${label} bei Erst- und Folgepatch`, async () => {
    const {patch, files} = fixture(source);
    const filter = buildPatchFilter("", []);
    await filter.prepare(patch, files);
    assert.ok(filter.correction(patch));
    await filter.prepare(patch, files);
    assert.equal(filter.blocked(patch), true);
  });
}

for (const [label, source] of Object.entries({
  Unabhängig: examples[3] + "\ndef update(case_number):\n    case_number.status = True",
  Methode: "class Queue:\n    def ordered(self, rows):\n        return sorted(rows, key=lambda entry: entry.rank)",
  Viele: "a=0\n".repeat(34000) + examples[0],
})) {
  test(`#220 eigenständige Projektion bleibt frei: ${label}`, async () => {
    const {patch, files} = fixture(source);
    const filter = buildPatchFilter("", []);
    await filter.prepare(patch, files);
    assert.equal(filter.blocked(patch), false);
  });
}

// Die Sichtung erkennt die Rolle der Fundstelle. Sie ist kein Freigabenachweis.
for (const [label, source] of Object.entries({
  Methode: "def ordering(row): return transform(row)\nclass View:\n    def show(self, rows): rows.sort(key=ordering)",
  Lambda: "def show(rows): rows.sort(key=lambda row: transform(row))",
  Vergleich: "def ordering(row): return row.rank is None, row.rank\ndef show(rows): return sorted(rows, key=ordering)",
  Index: "def show(rows, indices): return sorted(indices, key=lambda pos: rows[pos].rank)",
  LokalerVerweis: "def show(groups):\n    for rows in groups:\n        def ordering(pos): return rows[pos].rank\n        yield sorted(indices, key=ordering)",
  Liste: "[sorted(rows, key=lambda item: item.rank) for rows in groups]",
  Generator: "(sorted(rows, key=lambda item: item.rank) for rows in groups)",
  Verschachtelt: "select = lambda rows: sorted(rows, key=lambda item: item.rank)",
  ErsteIteration: "[sorted for sorted in sorted(rows, key=lambda item: item.rank)]",
  Vorgabe: "select = lambda sorted=sorted(rows, key=lambda item: item.rank): sorted",
  BenannteVorgabe: "select = lambda *, items=sorted(rows, key=lambda item: item.rank): items",
  Funktionsvorgabe: "def select(items=sorted(rows, key=lambda item: item.rank)): return items",
})) {
  test(`#220 Sichtung erkennt Sortierfunktion ohne Freigabe: ${label}`, async () => {
    const {patch, files} = fixture(source);
    assert.deepEqual(pythonKeyCandidates(patch, [], files), [patch.indexOf("key=")]);
    const filter = buildPatchFilter("", []);
    await filter.prepare(patch, files);
    assert.ok(filter.correction(patch));
    await filter.prepare(patch, files);
    assert.equal(filter.blocked(patch), true);
  });
}

test("#220 Sichtung ordnet unklare Namen keiner Sortierfunktion zu", () => {
  const declaration = "def ordering(row): return row.rank\n";
  const use = "rows.sort(key=ordering)";
  for (const source of [
    use, use + "\n" + declaration, declaration + "ordering = other\n" + use,
    declaration + "def show(ordering): " + use, declaration + "submit(key=ordering)",
    "if ready:\n    " + declaration + use, "@wrapper\n" + declaration + use,
    declaration + "def show(rows): return sorted(rows, key=ordering)\nsorted = other",
    "def show(sorted, rows): return sorted(rows, key=lambda item: item.rank)",
    "[sorted(rows, key=lambda item: item.rank) for sorted in functions]",
    "(sorted(rows, key=lambda item: item.rank) for sorted in functions)",
    "select = lambda sorted: sorted(rows, key=lambda item: item.rank)",
    "def select(sorted): return [x for x in sorted(rows, key=lambda item: item.rank)]",
    "def select(sorted): return lambda items=sorted(rows, key=lambda item: item.rank): items",
  ]) {
    const {patch, files} = fixture(source);
    assert.deepEqual(pythonKeyCandidates(patch, [], files), []);
  }
});
