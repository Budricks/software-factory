import test from "node:test";
import assert from "node:assert/strict";
import { redactProtocol } from "./protocol.ts";
import { buildPatchFilter } from "./patch-filter.ts";
import { pythonKeyCandidates } from "./python-key.ts";

const file = "modul.py";
const synthetic = "muster-" + "7".repeat(15);
function added(source: string) {
  const rows = source.trimEnd().split("\n");
  return ["diff --git a/modul.py b/modul.py", "new file mode 100644", "--- /dev/null", "+++ b/modul.py",
    `@@ -0,0 +1,${rows.length} @@`, ...rows.map(row => "+" + row), ""].join("\n");
}
for (const call of ["sorted(xs,", "min(xs,", "max(xs,", "xs.sort("]) {
  test("AST ordnet nur das key-Argument bei " + call + " ein", () => {
    const line = 'ort = "Grüße 🌱"; ' + call + ' key=lambda x: x)';
    for (const tail of ["", '; token="' + synthetic + '"', '\nsecret="' + synthetic + '"',
      '  # token="' + synthetic + '"', '\nu="https://u:' + synthetic + '@invalid.example"']) {
      const source = line + tail + "\n", patch = added(source);
      const hits = pythonKeyCandidates(patch, [], new Map([[file, { old: null, next: source }]]));
      assert.deepEqual(hits, [patch.indexOf("key=lambda")]);
      assert.ok(buildPatchFilter("", []).blocked(patch));
      if (tail) assert.ok(!redactProtocol(patch, []).includes(synthetic));
      assert.deepEqual(pythonKeyCandidates(patch, [synthetic], new Map([[file,{old:null,next:source}]])), tail ? [] : hits);
    }
  });
}
test("Bei einer Präfix-Zuweisung neben einem Sortierschlüssel bleibt nur das Lambda ein AST-Kandidat", () => {
  const line = 'items = sorted(xs, key=lambda x: x); password = f"' + synthetic + '"\n';
  const patch = added(line);
  assert.deepEqual(pythonKeyCandidates(patch, [], new Map([[file, { old: null, next: line }]])), [patch.indexOf("key=lambda")]);
  assert.ok(buildPatchFilter("", []).blocked(added(line.slice(line.indexOf("password")))));
  assert.ok(!redactProtocol(patch, []).includes(synthetic));
});

test("Kommentare, Strings, andere Aufrufe, fehlerhafte Syntax und abweichender Dateistand bleiben ungeklärt", () => {
  for (const line of ['# sorted(xs, key=lambda x: x)', '"""xs.sort(key=lambda x: x)"""',
    'foo(xs, key=lambda x: x)', 'sorted(xs, key=lambda x: x', 'sorted(xs, key="' + synthetic + '")']) {
    const source = line + "\n", patch = added(source);
    assert.deepEqual(pythonKeyCandidates(patch, [], new Map([[file, { old: null, next: source }]])), []);
    assert.ok(buildPatchFilter("", []).blocked(patch));
  }
  const patch = added('sorted(xs, key=lambda x: x)\n');
  assert.deepEqual(pythonKeyCandidates(patch, [], new Map()), []);
  assert.deepEqual(pythonKeyCandidates(patch, [], new Map([[file,{old:null,next:'"anderer Stand"\n'}]])), []);
});
test("Git-Kontext, Löschung und neuer Stand erhalten getrennte Trefferpositionen", () => {
  const old = "ü = 1\nsorted(a, key=lambda x: x)\nmin(a, key=lambda x: x)\n";
  const next = old.replace("min(a,", "max(a,");
  const patch = ["diff --git a/modul.py b/modul.py","--- a/modul.py","+++ b/modul.py","@@ -2,2 +2,2 @@",
    " sorted(a, key=lambda x: x)", "-min(a, key=lambda x: x)", "+max(a, key=lambda x: x)", ""].join("\n");
  assert.deepEqual(pythonKeyCandidates(patch, [], new Map([[file,{old,next}]])), [...patch.matchAll(/key=lambda/g)].map(m=>m.index));
  assert.deepEqual(pythonKeyCandidates(patch, [], new Map([[file,{old,next:next.replace("ü", "ö")}]])), []);
});
test("Einzelnes CR, doppelte Sektionen und nur scheinbar gültiger Python-Code bleiben ungeklärt", () => {
  const source = 'sorted(xs, key=lambda x: x)\n', patch = added(source);
  for (const code of ['ret = 0\rsorted(xs, key=lambda x: x)\n#          key=lambda x: x\n',
    'return sorted(xs, key=lambda x: x)\n',
    'sorted(xs, key=lambda x: x, key=lambda y: y)\n']) {
    assert.deepEqual(pythonKeyCandidates(added(code), [], new Map([[file, {old:null,next:code}]])), []);
  }
  for (const duplicate of [patch, patch.replace("a/modul.py b/modul.py", '"a/modul.py" "b/modul.py"')]) {
    assert.deepEqual(pythonKeyCandidates(patch + duplicate, [], new Map([[file,{old:null,next:source}]])), []);
  }
});
test("Weiterer Treffer im Lambda-Ausdruck bleibt separat gesperrt", () => {
  const source = 'sorted(xs, key=lambda x: dict(token="' + synthetic + '"))\n', patch = added(source);
  assert.deepEqual(pythonKeyCandidates(patch, [], new Map([[file,{old:null,next:source}]])), [patch.indexOf("key=lambda")]);
  assert.ok(buildPatchFilter("", []).blocked(patch));
  assert.ok(!redactProtocol(patch, []).includes(synthetic));
});
test("Über 50 Treffer bleiben auch bei identischen Mustern ungeklärt", () => {
  const source = "sorted(xs, key=lambda x: x)\n".repeat(51);
  assert.deepEqual(pythonKeyCandidates(added(source), [], new Map([[file, {old:null,next:source}]])), []);
  assert.ok(buildPatchFilter("", []).blocked(added(source)));
});
