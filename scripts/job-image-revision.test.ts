// Tests: Das Job-Image trägt seinen Bau-Commit als OCI-Label (#120). Ohne Docker im Job-Container belegt dieser Test
// das Dockerfile selbst; die echten Builds prüft das Update-Skript nach dem Merge.
// Ausführen: node --experimental-strip-types --test scripts/job-image-revision.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');

/** Anweisungen des Dockerfiles ohne Kommentare und Leerzeilen, Fortsetzungszeilen zusammengezogen */
function anweisungen(text: string): string[] {
  const out: string[] = [];
  let teil = '';
  for (const roh of text.split('\n')) {
    if (!teil && /^\s*(#|$)/.test(roh)) continue;
    const zeile = roh.replace(/\s+$/, '');
    if (zeile.endsWith('\\')) { teil += zeile.slice(0, -1) + ' '; continue; }
    out.push((teil + zeile).trim());
    teil = '';
  }
  if (teil) out.push(teil.trim());
  return out;
}

test('Dockerfile: ARG FACTORY_REVISION=unbekannt vor LABEL org.opencontainers.image.revision=$FACTORY_REVISION in derselben Stage', () => {
  const a = anweisungen(read('image/Dockerfile'));
  const arg = a.findIndex((z) => /^ARG\s+FACTORY_REVISION=unbekannt$/.test(z));
  const label = a.findIndex((z) => /^LABEL\s+org\.opencontainers\.image\.revision=\$\{?FACTORY_REVISION\}?$/.test(z));
  assert.ok(arg >= 0, 'ARG FACTORY_REVISION=unbekannt fehlt');
  assert.ok(label >= 0, 'LABEL org.opencontainers.image.revision=$FACTORY_REVISION fehlt');
  assert.ok(arg < label, 'ARG muss vor dem LABEL stehen');
  // Dieselbe Stage: zwischen ARG und LABEL kein neues FROM (ein ARG vor dem ersten FROM gälte im LABEL nicht)
  const froms = a.map((z, i) => (/^FROM\s/i.test(z) ? i : -1)).filter((i) => i >= 0);
  assert.ok(froms.length > 0 && froms[0] < arg, 'ARG muss nach dem FROM stehen');
  assert.ok(!froms.some((f) => f > arg && f < label), 'zwischen ARG und LABEL beginnt eine neue Stage');
  // Nur ein ARG FACTORY_REVISION, damit die Vorgabe eindeutig ist
  assert.equal(a.filter((z) => /^ARG\s+FACTORY_REVISION\b/.test(z)).length, 1);
});

const REV = '--build-arg FACTORY_REVISION=$(git rev-parse HEAD)';

test('Betriebsdoku zum OpenAI-Betrieb baut das Job-Image an beiden Stellen mit der Revision', () => {
  const zeilen = read('docs/openai-betrieb.md').split('\n').filter((z) => /docker\s+build\b.*image\/Dockerfile/.test(z));
  assert.equal(zeilen.length, 2, 'zwei Bau-Stellen erwartet');
  for (const z of zeilen) assert.ok(z.includes(REV), `ohne Revision: ${z.trim()}`);
});

test('setup.sh baut beim Erstbau und in factory-rollout mit der Revision, im Rollout erst zur Laufzeit ausgewertet', () => {
  const zeilen = read('setup.sh').split('\n');
  const erst = zeilen.filter((z) => /^docker build .*image\/Dockerfile/.test(z));
  assert.equal(erst.length, 1);
  assert.ok(erst[0].includes(REV), `Erstbau ohne Revision: ${erst[0]}`);
  const rollout = zeilen.find((z) => z.includes('/usr/local/bin/factory-rollout') && z.startsWith('printf '));
  assert.ok(rollout, 'factory-rollout wird per printf geschrieben');
  // Das printf-Format steht in einfachen Anführungszeichen: $(git rev-parse HEAD) landet wörtlich im Skript
  const format = rollout!.match(/^printf '([^']*)'/);
  assert.ok(format, 'printf-Format in einfachen Anführungszeichen');
  assert.ok(format![1].includes(REV), 'Rollout-Bau ohne Revision');
  const pull = format![1].indexOf('git pull'), bau = format![1].indexOf(REV);
  assert.ok(pull >= 0 && pull < bau, 'Revision wird nach git pull gelesen');
});
