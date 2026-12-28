import assert from "node:assert/strict";
import { test } from "node:test";
import { gruenerVerifyNachweis } from "./verify.ts";

const grueneVerifySha = (lesen: () => string | null) => gruenerVerifyNachweis(lesen)?.sha ?? null;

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
  const mutations = {
    name: [...fremd.filter((x) => x !== "0"), 0, true, []], cmd: [...fremd.filter((x) => x !== "0"), 0, true, []],
    exit: [...fremd, true, 1, 0.1, 256, []], tail: [null, false, Buffer.from("0"), 0, -1, {}, []],
  };
  for (const [feld, werte] of Object.entries(mutations)) {
    for (const wert of [...werte, ...Array.from({ length: 32 }, () => werte[next() % werte.length])]) {
      assert.equal(pruefen({ ...nachweis, results: [{ ...ergebnis, [feld]: wert }] }), null, feld);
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

test("Verify-Rohtext lehnt doppelte JSON-Schlüssel auf allen Ebenen ab", () => {
  const roh = JSON.stringify(nachweis);
  for (const doppelt of [
    roh.replace('"ok":true', '"ok":false,"ok":true'),
    roh.replace('"exit":0', '"exit":1,"exit":0'),
    roh.replace('"exit":0', String.raw`"ex\u0069t":1,"exit":0`),
    roh.replace(/}$/, ',"meta":[{"flag":1,"flag":0}]}'),
  ]) assert.equal(grueneVerifySha(() => doppelt), null, doppelt);
  assert.equal(pruefen({ ...nachweis, meta: [{ flag: 1 }, { flag: 0 }],
    results: [{ ...ergebnis, tail: String.raw`{"exit":1,"exit":0}` }] }), sha);
});

test("Verify-Rohtext verlangt das kanonische Exit-Token 0 ohne Zahlenrundung", () => {
  const roh = JSON.stringify({ ...nachweis, results: [ergebnis, { name: "zweiter", cmd: "true", tail: "", exit: 0 }] })
    .replace('"results":[', String.raw`"res\u0075lts" : [`);
  for (const token of ["1e-324", "-1e-324", "1e-323", "-0", "0.0", "0e3", '"0"']) {
    const variante = roh.replace('"exit":0}]', String.raw`"ex\u0069t" : ${token} }]`);
    assert.notEqual(variante, roh);
    assert.equal(grueneVerifySha(() => variante), null, token);
  }
  const kanonisch = roh.replace('"exit":0', String.raw`"ex\u0069t" : 0 `)
    .replace(/}$/, `,"meta":[{"results":[{"exit":1e-324}]}]}`);
  assert.equal(grueneVerifySha(() => kanonisch), sha);
});

test("Verify-Leseausnahmen bleiben auf die fehlerhafte Quelle begrenzt", () => {
  for (const fehler of [new Error("Datei nicht lesbar"), new RangeError("Fehler beim Lesen"), null, "Leseabbruch"]) {
    assert.equal(grueneVerifySha(() => { throw fehler; }), null);
    assert.equal(pruefen(nachweis), sha);
  }
  assert.equal(grueneVerifySha(() => '{"unvollständig":'), null);
});
