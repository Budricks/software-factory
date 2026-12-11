// Rollout-Doku (#63, Spec #51 Anforderung 4): Überall, wo die Doku das Job-Image baut, folgt die Lesbarkeitsprüfung
// als pwuser als Pflichtschritt mit Aufruf, erwartetem Ergebnis und dem Hinweis, bei Rot nicht auszurollen.
// Die Bau-Stellen der Doku liegen auf dem VPS (kein Kontext colima-factory, kein linux/arm64): Dort steht die Prüfung
// direkt per docker run mit derselben Probe wie in der Prüfdatei, nicht der Studio-Prüfweg (der dort nie grün wird).
// Die genannte Prüfdatei muss im Repo liegen und die Lesbarkeit wirklich als pwuser prüfen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const PRUEFDATEI = 'checks/51.json';
const AUFRUF = `bash scripts/studio-image-check.sh "$REF" ${PRUEFDATEI} "$OUT"`;

type Check = { name: string; user?: string; argv?: string[]; output_contains?: string; expect?: string; exit_code?: number };
const spec = JSON.parse(read(PRUEFDATEI)) as { version: number; checks: Check[] };
const check = (name: string) => {
  const c = spec.checks.find((x) => x.name === name);
  assert.ok(c?.argv, `${PRUEFDATEI}: Check ${name}`);
  return c!.argv!;
};

// Pflicht-Aufrufe auf dem VPS: abgeschottet wie der Studio-Prüfweg (ohne Netz, schreibgeschützt, ohne Capabilities, als pwuser).
const VPS_DOCKER = 'docker run --rm --network none --read-only --cap-drop ALL --user pwuser';
const lesbarArgv = check('nichts-unlesbar-fuer-pwuser');
const VPS_LESBAR = `${VPS_DOCKER} --entrypoint bash software-factory-job:latest -c "$PROBE" ${lesbarArgv.slice(3).join(' ')}; echo "Exit $?"`;
const reportArgv = check('factory-report-unbekannter-stand');
const shellWort = (a: string) => (/^[A-Za-z0-9_\/.:=-]+$/.test(a) ? a : `"${a}"`);
const VPS_REPORT = `${VPS_DOCKER} --entrypoint ${reportArgv[0]} software-factory-job:latest ${reportArgv.slice(1).map(shellWort).join(' ')}; echo "Exit $?"`;

// Alle Doku-Dateien, in denen ein Image-Bau vorkommen kann.
const dokus = ['README.md', ...readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

// Bau-Stellen: Codezeilen mit `docker build … image/Dockerfile` oder ein eigener Befehl `factory-rollout` bzw. `./setup.sh`
// (beide bauen ebenfalls).
function bauStellen(text: string): number[] {
  const stellen: number[] = [];
  let imCode = false;
  text.split('\n').forEach((zeile, i) => {
    if (/^\s*```/.test(zeile)) { imCode = !imCode; return; }
    if (!imCode) return;
    if (/docker\s+(--context\s+\S+\s+)?build\b.*image\/Dockerfile/.test(zeile) || /^\s*(factory-rollout|\.\/setup\.sh)\s*$/.test(zeile)) stellen.push(i);
  });
  return stellen;
}

// Text nach einer Bau-Stelle bis zur nächsten Überschrift.
function danach(text: string, zeile: number): string {
  const rest = text.split('\n').slice(zeile + 1);
  const ende = rest.findIndex((z) => /^#{1,6} /.test(z));
  return rest.slice(0, ende < 0 ? undefined : ende).join('\n');
}

// Die Zuweisung PROBE=$(cat <<'EOF' … EOF) aus der Doku so ausführen, wie die Shell sie sieht, und den Wert liefern.
function probeAusDoku(abschnitt: string, ort: string): string {
  const m = abschnitt.match(/^([ \t]*)PROBE=\$\(cat <<'EOF'\n[\s\S]*?\n\1EOF\n\1\)$/m);
  assert.ok(m, `${ort}: PROBE als Heredoc`);
  const zuweisung = m![0].split('\n').map((z) => z.slice(m![1].length)).join('\n');
  const r = spawnSync('bash', ['-c', `${zuweisung}\nprintf %s "$PROBE"`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('jede Bau-Stelle in der Doku nennt danach die Lesbarkeitsprüfung als ausführbare VPS-Pflicht mit Ergebnis und Rot-Regel', () => {
  const gefunden: string[] = [];
  for (const datei of dokus) {
    const text = read(datei);
    for (const z of bauStellen(text)) {
      const ort = `${datei}:${z + 1}`;
      gefunden.push(ort);
      const abschnitt = danach(text, z);
      assert.match(abschnitt, /Pflicht/, `${ort}: Pflichthinweis`);
      assert.match(abschnitt, /Lesbarkeitsprüfung/, `${ort}: Lesbarkeitsprüfung`);
      // Ausführbar auf dem VPS: kein Studio-Prüfweg, sondern docker run mit derselben Probe wie in der Prüfdatei.
      assert.ok(!abschnitt.includes(AUFRUF), `${ort}: kein Studio-Prüfweg (nur Kontext colima-factory, linux/arm64)`);
      assert.equal(probeAusDoku(abschnitt, ort), lesbarArgv[2], `${ort}: Probe wie in ${PRUEFDATEI}`);
      assert.ok(abschnitt.includes(VPS_LESBAR), `${ort}: Aufruf der Lesbarkeitsprobe\n  erwartet: ${VPS_LESBAR}`);
      assert.ok(abschnitt.includes(VPS_REPORT), `${ort}: Aufruf factory-report mit unbekanntem Stand\n  erwartet: ${VPS_REPORT}`);
      assert.ok(abschnitt.includes(PRUEFDATEI), `${ort}: nennt ${PRUEFDATEI}`);
      assert.match(abschnitt, /Exit 0/, `${ort}: erwartetes Ergebnis der Probe`);
      assert.match(abschnitt, /Alles lesbar für Nutzer pwuser/, `${ort}: erwartete Ausgabe der Probe`);
      assert.match(abschnitt, /Exit 2/, `${ort}: erwartetes Ergebnis factory-report`);
      assert.match(abschnitt, /Unbekannter Stand/, `${ort}: erwartete Ausgabe factory-report`);
      assert.match(abschnitt, /Rot[^.]*(nicht ausrollen|Rückweg)/, `${ort}: bei Rot nicht ausrollen bzw. Rückweg`);
      assert.match(abschnitt, /studio-image-check\.md#pflicht-nach-jedem-image-bau/, `${ort}: Verweis auf die Anleitung`);
    }
  }
  // Bekannte Bau-Stellen müssen erkannt sein, damit der Test nicht leer durchläuft.
  const zeileVon = (datei: string, muster: RegExp) => read(datei).split('\n').findIndex((z) => muster.test(z)) + 1;
  for (const muss of ['docs/openai-betrieb.md', 'docs/pocock-workflow.md', 'README.md',
    `docs/hostinger-vps-setup.md:${zeileVon('docs/hostinger-vps-setup.md', /^\.\/setup\.sh$/)}`,
    `docs/hostinger-vps-setup.md:${zeileVon('docs/hostinger-vps-setup.md', /^factory-rollout$/)}`]) {
    assert.ok(gefunden.some((o) => o === muss || o.startsWith(muss + ':')), `Bau-Stelle ${muss} erkannt`);
  }
});

test('Rückweg „Version zurück“: Prüfung hängt nicht vom ausgecheckten Stand ab; Studio-Prüfweg aus separatem Checkout von main', () => {
  const text = read('docs/openai-betrieb.md');
  const rueckweg = text.slice(text.indexOf('### 2. Version zurück'), text.indexOf('## Architekturentscheidungen'));
  assert.match(rueckweg, /git checkout <VORIGER-COMMIT>/);
  // Studio: Skript und Prüfdatei aus demselben sauberen Checkout von main (das Skript nimmt nur eingecheckte Dateien seines Repos).
  assert.ok(rueckweg.includes('git worktree add --detach "$TMP/main" main'), 'separater Checkout von main');
  assert.ok(rueckweg.includes('bash "$TMP/main/scripts/studio-image-check.sh" "$REF" "$TMP/main/checks/51.json" "$OUT"'),
    'Skript und Prüfdatei aus dem separaten Checkout');
  assert.ok(rueckweg.includes('git worktree remove "$TMP/main"'), 'Checkout danach entfernen');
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
  assert.equal(spec.version, 1);
  const lesbar = spec.checks.find((c) => c.output_contains === 'Alles lesbar für Nutzer pwuser');
  assert.ok(lesbar, 'Positivfall mit der in der Doku erwarteten Ausgabe');
  assert.equal(lesbar!.user, 'pwuser');
  assert.ok(spec.checks.some((c) => c.user === 'pwuser' && c.expect === 'fail'), 'Negativfall als pwuser');
});

test('setup.sh weist nach dem Image-Bau auf die Pflichtprüfung auf dem VPS hin', () => {
  const setup = read('setup.sh').split('\n');
  const bau = setup.findIndex((z) => /^docker build .*image\/Dockerfile/.test(z));
  assert.ok(bau >= 0, 'Image-Bau in setup.sh');
  const folgend = setup.slice(bau + 1, bau + 6).join('\n');
  assert.match(folgend, /Lesbarkeitsprüfung/);
  assert.match(folgend, /docs\/hostinger-vps-setup\.md/);
});
