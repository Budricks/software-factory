import assert from "node:assert/strict";
import { test } from "node:test";
import { grueneVerifySha } from "./verify.ts";

const sha = "a".repeat(40);
const ergebnis = { name: "test", cmd: "true", exit: 0, tail: "" };
const nachweis = { sha, ok: true, results: [ergebnis] };
const pruefen = (wert: unknown) => grueneVerifySha(() => JSON.stringify(wert));

test("Zufallsprobe: Verify-Grenze weist Fremdtypen und nur teilweise passende Werte zurück", () => {
  const fremd = [null, false, Buffer.from("0"), "0", -1, "", " \t\n", {}];
  const felder = ["sha", "ok", "results"] as const;
  let seed = 0x162;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 16;
  for (const feld of felder) {
    for (const wert of [...fremd, 0, ...Array.from({ length: 32 }, () => fremd[next() % fremd.length])]) {
      assert.equal(pruefen({ ...nachweis, [feld]: wert }), null, feld);
    }
  }
  for (const wert of [...fremd, true, 1, 0.1, 256]) {
    assert.equal(pruefen({ ...nachweis, results: [ergebnis, { ...ergebnis, name: "zweiter", exit: wert }] }), null);
  }
  for (const wert of [sha.slice(1), `${sha}\n`, `prefix${sha}`, `${sha.slice(1)}g`]) {
    assert.equal(pruefen({ ...nachweis, sha: wert }), null);
  }
  assert.equal(pruefen({ ...nachweis, results: [ergebnis, ergebnis] }), null);
  assert.equal(pruefen(nachweis), sha);
  assert.equal(pruefen({ ...nachweis, sha: "a".repeat(64) }), "a".repeat(64));
});

test("Verify-Leseausnahmen bleiben auf die fehlerhafte Quelle begrenzt", () => {
  for (const fehler of [new Error("Datei nicht lesbar"), new RangeError("Fehler beim Lesen"), null, "Leseabbruch"]) {
    assert.equal(grueneVerifySha(() => { throw fehler; }), null);
    assert.equal(pruefen(nachweis), sha);
  }
  assert.equal(grueneVerifySha(() => '{"unvollständig":'), null);
});
