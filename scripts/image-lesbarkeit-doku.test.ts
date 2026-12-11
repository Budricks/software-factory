// Rollout-Doku (#63, Spec #51 Anforderung 4): Überall, wo die Doku das Job-Image baut, folgt die Lesbarkeitsprüfung
// als pwuser als Pflichtschritt mit Aufruf, erwartetem Ergebnis und dem Hinweis, bei Rot nicht auszurollen.
// Die genannte Prüfdatei muss im Repo liegen und die Lesbarkeit wirklich als pwuser prüfen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const PRUEFDATEI = 'checks/51.json';
const AUFRUF = `bash scripts/studio-image-check.sh "$REF" ${PRUEFDATEI} "$OUT"`;

// Alle Doku-Dateien, in denen ein Image-Bau vorkommen kann.
const dokus = ['README.md', ...readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

// Bau-Stellen: Codezeilen mit `docker build … image/Dockerfile` oder ein eigener Befehl `factory-rollout` (baut ebenfalls).
function bauStellen(text: string): number[] {
  const stellen: number[] = [];
  let imCode = false;
  text.split('\n').forEach((zeile, i) => {
    if (/^\s*```/.test(zeile)) { imCode = !imCode; return; }
    if (!imCode) return;
    if (/docker\s+(--context\s+\S+\s+)?build\b.*image\/Dockerfile/.test(zeile) || /^\s*factory-rollout\s*$/.test(zeile)) stellen.push(i);
  });
  return stellen;
}

// Text nach einer Bau-Stelle bis zur nächsten Überschrift.
function danach(text: string, zeile: number): string {
  const rest = text.split('\n').slice(zeile + 1);
  const ende = rest.findIndex((z) => /^#{1,6} /.test(z));
  return rest.slice(0, ende < 0 ? undefined : ende).join('\n');
}

test('jede Bau-Stelle in der Doku nennt danach die Lesbarkeitsprüfung als Pflicht mit Aufruf, Ergebnis und Rot-Regel', () => {
  const gefunden: string[] = [];
  for (const datei of dokus) {
    const text = read(datei);
    for (const z of bauStellen(text)) {
      const ort = `${datei}:${z + 1}`;
      gefunden.push(ort);
      const abschnitt = danach(text, z);
      assert.match(abschnitt, /Pflicht/, `${ort}: Pflichthinweis`);
      assert.match(abschnitt, /Lesbarkeitsprüfung/, `${ort}: Lesbarkeitsprüfung`);
      assert.ok(abschnitt.includes(PRUEFDATEI), `${ort}: nennt ${PRUEFDATEI}`);
      assert.match(abschnitt, /Exit 0/, `${ort}: erwartetes Ergebnis`);
      assert.match(abschnitt, /Alles lesbar für Nutzer pwuser/, `${ort}: erwartete Ausgabe`);
      assert.match(abschnitt, /Rot[^.]*(nicht ausrollen|Rückweg)/, `${ort}: bei Rot nicht ausrollen bzw. Rückweg`);
      assert.match(abschnitt, /studio-image-check\.md#pflicht-nach-jedem-image-bau/, `${ort}: Verweis auf die Anleitung`);
    }
  }
  // Bekannte Bau-Stellen (Stand #63) müssen erkannt sein, damit der Test nicht leer durchläuft.
  for (const muss of ['docs/openai-betrieb.md', 'docs/hostinger-vps-setup.md', 'docs/pocock-workflow.md']) {
    assert.ok(gefunden.some((o) => o.startsWith(muss + ':')), `Bau-Stelle in ${muss} erkannt`);
  }
});

test('Anleitung zum Studio-Prüfweg beschreibt Pflichtprüfung, Nutzerwahl pwuser, Prüfdatei und Anlass', () => {
  const runbook = read('docs/studio-image-check.md');
  const teile = runbook.split(/^## /m);
  const pflicht = teile.find((t) => /^Pflicht nach jedem Image-Bau/.test(t));
  assert.ok(pflicht, 'Abschnitt „Pflicht nach jedem Image-Bau“');
  assert.ok(pflicht!.includes(AUFRUF), 'genauer Aufruf mit der Lesbarkeits-Prüfdatei');
  assert.match(pflicht!, /image inspect software-factory-job:latest --format '\{\{\.Id\}\}'/, 'Referenz aus der Abbild-ID');
  assert.match(pflicht!, /Exit 0/);
  assert.match(pflicht!, /"result": "pass"/);
  assert.match(pflicht!, /Alles lesbar für Nutzer pwuser/);
  assert.match(pflicht!, /Unlesbar für Nutzer pwuser/, 'so sieht Rot aus');
  assert.match(pflicht!, /Rot[^.]*nicht ausrollen/);
  assert.match(pflicht!, /Rückweg/);
  assert.match(pflicht!, /600/);
  assert.match(pflicht!, /700/);
  assert.match(pflicht!, /x-Bit/, 'Anlass: Git zeigt nur das x-Bit');
  // Nutzerwahl im Format der Prüfdatei
  const format = teile.find((t) => /^2\. Prüfdatei anlegen/.test(t));
  assert.ok(format, 'Abschnitt zur Prüfdatei');
  assert.match(format!, /`user`/);
  assert.match(format!, /`"pwuser"`/);
  assert.match(format!, /`"65532:65532"`/);
  assert.ok(format!.includes(PRUEFDATEI), 'Lesbarkeits-Prüfdatei im Format-Abschnitt genannt');
});

test('die genannte Lesbarkeits-Prüfdatei liegt im Repo und prüft als pwuser', () => {
  assert.ok(existsSync(join(root, PRUEFDATEI)), `${PRUEFDATEI} existiert`);
  const spec = JSON.parse(read(PRUEFDATEI)) as { version: number; checks: { user?: string; output_contains?: string; expect?: string }[] };
  assert.equal(spec.version, 1);
  const lesbar = spec.checks.find((c) => c.output_contains === 'Alles lesbar für Nutzer pwuser');
  assert.ok(lesbar, 'Positivfall mit der in der Doku erwarteten Ausgabe');
  assert.equal(lesbar!.user, 'pwuser');
  assert.ok(spec.checks.some((c) => c.user === 'pwuser' && c.expect === 'fail'), 'Negativfall als pwuser');
});

test('setup.sh weist nach dem Image-Bau auf die Pflichtprüfung hin', () => {
  const setup = read('setup.sh').split('\n');
  const bau = setup.findIndex((z) => /^docker build .*image\/Dockerfile/.test(z));
  assert.ok(bau >= 0, 'Image-Bau in setup.sh');
  const folgend = setup.slice(bau + 1, bau + 6).join('\n');
  assert.match(folgend, /Lesbarkeitsprüfung/);
  assert.match(folgend, /docs\/studio-image-check\.md/);
});
