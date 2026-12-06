import test from 'node:test';
import assert from 'node:assert/strict';
import { describeVersion } from './version.mjs';

test('Unbekannter Stand hat Vorrang vor positivem Rückstand', () => {
  assert.deepEqual(describeVersion({ name: 'Pocock', behind: 28, reachable: false }), {
    status: 'unknown', text: 'Pocock: Stand unbekannt',
  });
});

test('Alle Ergebnisfälle lassen die Eingabe und den Namen unverändert', () => {
  for (const [behind, reachable] of [[0, false], [0, true], [2, true]]) {
    const input = Object.freeze({ name: ' Factory ', behind, reachable });
    const before = { ...input };
    const result = describeVersion(input);
    assert.deepEqual(input, before);
    assert.ok(result.text.startsWith(' Factory : '));
  }
});

// Vereinbarte Testnaht laut SPEC.md: ausschließlich die öffentliche reine Funktion.
test('Nicht erreichbarer Baustein bleibt auch bei null Rückstand unbekannt', () => {
  assert.deepEqual(describeVersion({ name: 'Pocock', behind: 0, reachable: false }), {
    status: 'unknown', text: 'Pocock: Stand unbekannt',
  });
});

test('Erreichbarer Baustein ohne Rückstand ist aktuell', () => {
  assert.deepEqual(describeVersion({ name: 'Factory', behind: 0, reachable: true }), {
    status: 'current', text: 'Factory: aktuell',
  });
});

test('Erreichbarer Baustein mit Rückstand nennt die neuen Commits', () => {
  assert.deepEqual(describeVersion({ name: 'Pocock', behind: 28, reachable: true }), {
    status: 'updates-available', text: 'Pocock: 28 neue Commits',
  });
});

test('Ungültige Eingabestrukturen werfen ausdrücklich TypeError', () => {
  for (const input of [undefined, null, [], 'Pocock', 7, true, () => {}, {}]) {
    assert.throws(() => describeVersion(input), TypeError);
  }
});

test('Name muss ein nichtleerer String sein, ohne Typumwandlung', () => {
  for (const name of ['', undefined, null, 0, true, [], {}, new String('Pocock')]) {
    assert.throws(() => describeVersion({ name, behind: 0, reachable: false }), TypeError);
  }
});

test('Rückstand muss eine nichtnegative ganze Zahl sein, auch bei unbekanntem Stand', () => {
  for (const behind of [-1, 0.5, NaN, Infinity, -Infinity, '0', false, null, undefined, 0n]) {
    assert.throws(() => describeVersion({ name: 'Pocock', behind, reachable: false }), TypeError);
  }
});

test('Erreichbarkeit muss Boolean sein und akzeptiert keine truthy/falsy-Ersatzwerte', () => {
  for (const reachable of [1, 0, 'true', 'false', '', null, undefined, [], {}, new Boolean(false)]) {
    assert.throws(() => describeVersion({ name: 'Factory', behind: 0, reachable }), TypeError);
  }
});
