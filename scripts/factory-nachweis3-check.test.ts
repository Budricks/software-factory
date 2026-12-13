// Auswertung des Nachweis-3-Belegs im Ticket (image/bin/factory-nachweis3-check, #103), mit simuliertem gh.
// Der Prüfer setzt einen gültigen, grünen Studio-Beleg voraus (geprüft von factory-image-check) und vergleicht den
// Kandidaten-Digest mit dem Issue-Text und dem Studio-Beleg (Entscheidung A in #79).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { COMMIT, MARKE } from './laeufer-pruefung.ts';

const root = new URL('..', import.meta.url).pathname;
const command = join(root, 'image', 'bin', 'factory-nachweis3-check');
const digest = `sha256:${'a'.repeat(64)}`;
const other = `sha256:${'b'.repeat(64)}`;
const studioCommit = '0123456789abcdef0123456789abcdef01234567';
const studioMarker = '<!-- software-factory:image-check -->';
const checksContent = '{\n  "version": 1,\n  "checks": []\n}\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

type Obj = Record<string, unknown>;

// ---------- Studio-Beleg (wie in scripts/factory-image-check.test.ts) ----------
function studioJson(overrides: Obj = {}): string {
  return JSON.stringify({
    format: 1, image: `factory30-candidate@${digest}`, digest, platform: 'linux/arm64',
    timestamp: '2026-12-08T10:00:00Z', script_commit: studioCommit,
    checks_file: { path: 'checks/30.json', sha256: sha(checksContent) }, result: 'pass',
    checks: [{ name: 'node-version', expect: 'pass', exit_code: 0, result: 'pass', output: 'v22.1.0\n', output_truncated: false }],
    ...overrides,
  }, null, 2) + '\n';
}
const studioEvidence = (json = studioJson(), hash = sha(json)) =>
  `${studioMarker}\n\`\`\`json\n${json}\`\`\`\n${hash}  result.json\n`;

// ---------- Nachweis-3-Beleg (Felder wie Typ Beleg in scripts/laeufer-pruefung.ts) ----------
const fall = (name: string, tor: string, art: string, over: Obj = {}) => ({
  name, tor, art, erwartet: art === 'negativ' ? 'abgelehnt' : 'angenommen', pflicht: art === 'negativ',
  exitcode: 0, signal: null, tests: 1, bestanden: 1, uebersprungen: 0, ergebnis: 'grün', ...over,
});
const reihe = (over: Obj = {}) => ({
  nachweis: 2, name: 'image/openai', dateien: ['nachbau-e2e.test.ts', 'phasen.test.ts'],
  tests: 12, pass: 12, fail: 0, skipped: 0, cancelled: 0, todo: 0, exit_code: 0, signal: null, ergebnis: 'grün', ...over,
});
function belegObj(overrides: Obj = {}): Obj {
  return {
    version: 1, nachweis: 3, bezug: '#30 (Läufer-Prüftore und Pflichtsuite image/openai/, PR #31)',
    zeitpunkt: '2026-12-13T10:00:00.000Z', node: 'v26.0.0', commit: COMMIT, commit_erwartet: COMMIT,
    kandidat_digest: digest, laeufer_baum: '179bc553b265008af7782dd9a943072190777204', faelle_sha256: 'e'.repeat(64),
    skript_commit: 'f'.repeat(40), ergebnis: 'grün', gruende: [],
    faelle: [fall('V positiv', 'Verify-SHA', 'positiv'), fall('V falscher SHA', 'Verify-SHA', 'negativ'),
      fall('W positiv', 'Wiederholungssperre', 'positiv'), fall('W wiederholter Lauf', 'Wiederholungssperre', 'negativ')],
    testreihen: [reihe()],
    ...overrides,
  };
}
const belegJson = (overrides: Obj = {}) => JSON.stringify(belegObj(overrides), null, 2) + '\n';
// Postformat aus docs/studio-image-check.md (Abschnitt Nachweis 3): Überschrift, Marke, json-Block, sha256-Zeile.
const n3Evidence = (json = belegJson(), hashLine = `${sha(json)}  nachweis-3.json`) =>
  `### Nachweis 3 und Nachweis 2: Pflichtsuite image/openai/\n\n${MARKE}\n\`\`\`json\n${json}\`\`\`\n${hashLine}\n`;

type Comment = { login: string; body: string; created_at: string };
const comment = (body: string, created_at = '2026-12-13T11:00:00Z', login = 'Budricks'): Comment => ({ login, body, created_at });
const studio = comment(studioEvidence(), '2026-12-13T09:00:00Z');

type Setup = { issueBody?: string; comments?: Comment[]; env?: Record<string, string>; ghFails?: string };

function run(t: { after: (fn: () => void) => void }, setup: Setup = {}, args = ['30']) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-nachweis3-check-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const issue = { number: 30, body: setup.issueBody ?? `Abbild \`factory30-candidate@${digest}\` (linux/arm64) prüfen.` };
  const comments = (setup.comments ?? [studio, comment(n3Evidence())]).map((c, i) =>
    ({ id: i + 1, user: { login: c.login }, body: c.body, created_at: c.created_at }));
  writeFileSync(join(dir, 'issue.json'), JSON.stringify(issue));
  writeFileSync(join(dir, 'contents.json'), JSON.stringify({ path: 'checks/30.json', encoding: 'base64',
    content: Buffer.from(checksContent).toString('base64') + '\n' }));
  // Zwei Seiten wie bei gh api --paginate (aneinandergehängte Arrays).
  writeFileSync(join(dir, 'comments.json'), JSON.stringify(comments.slice(0, 1)) + JSON.stringify(comments.slice(1)));
  writeFileSync(join(dir, 'gh'), `#!/bin/bash
set -eu
case "$*" in
  *"\${GH_FAILS:-nie}"*) echo 'gh: HTTP 502' >&2; exit 1;;
  'api repos/Budricks/software-factory/issues/30') cat "${dir}/issue.json";;
  'api --paginate repos/Budricks/software-factory/issues/30/comments') cat "${dir}/comments.json";;
  'api repos/Budricks/software-factory') echo '{"owner":{"login":"Budricks"},"default_branch":"main"}';;
  'api repos/Budricks/software-factory/compare/main...${studioCommit}') echo '{"status":"behind"}';;
  'api repos/Budricks/software-factory/contents/checks/30.json?ref=${studioCommit}') cat "${dir}/contents.json";;
  *) echo "unerwarteter gh-Aufruf: $*" >&2; exit 97;;
esac
`, { mode: 0o700 });
  const result = spawnSync('bash', [command, ...args], { encoding: 'utf8', env: {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, REPO: 'Budricks/software-factory',
    GH_FAILS: setup.ghFails ?? 'nie-und-nimmer', ...setup.env,
  } });
  return { ...result, out: result.stdout + result.stderr };
}

function fails(r: { status: number | null; stdout: string; stderr: string; out: string }, diagnosis: RegExp) {
  assert.equal(r.status, 1, r.out);
  assert.match(r.stderr, diagnosis);
  assert.doesNotMatch(r.stdout, /Nachweis 3 grün/);
}

test('korrekter Beleg (Prüfsumme, Commit, Digest gleich Issue-Text und Studio-Beleg, alles grün) → Exit 0', (t) => {
  const r = run(t);
  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, /Nachweis 3 grün/);
  assert.match(r.stdout, new RegExp(digest));
  assert.match(r.stdout, new RegExp(COMMIT));
  assert.match(r.stdout, /4\/4 Fälle grün/);
  assert.match(r.stdout, /image\/openai: 12 Tests/);
});

test('bei mehreren Belegen des Eigentümers gilt der neueste; fremder Autor wird ignoriert', (t) => {
  const red = n3Evidence(belegJson({ ergebnis: 'rot' }));
  fails(run(t, { comments: [studio, comment(n3Evidence(), '2026-12-13T10:00:00Z'), comment(red, '2026-12-13T12:00:00Z')] }),
    /Gesamtergebnis ist 'rot'/);
  const ok = run(t, { comments: [studio, comment(red, '2026-12-13T10:00:00Z'), comment(n3Evidence(), '2026-12-13T12:00:00Z'),
    comment(red, '2026-12-13T13:00:00Z', 'mallory')] });
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.stderr, /fremder Autoren ignoriert: mallory/);
});

test('abweichender Kandidaten-Digest gegen Issue-Text → Exit 1', (t) => {
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ kandidat_digest: other })))] }),
    new RegExp(`kandidat_digest im Beleg \\(${other}\\) entspricht nicht dem Digest im Ticket \\(${digest}\\)`));
  fails(run(t, { issueBody: 'Kein Digest hier.' }), /kein Digest|Studio-Beleg/);
});

test('abweichender Kandidaten-Digest gegen Studio-Beleg → Exit 1', (t) => {
  // Studio-Beleg misst einen anderen Digest als Ticket und Nachweis-3-Beleg: Der Kandidat ist nicht belegt.
  const r = run(t, { comments: [comment(studioEvidence(studioJson({ digest: other }))), comment(n3Evidence())] });
  fails(r, /Studio-Beleg/);
  assert.match(r.stderr, new RegExp(other));
  // Ticket und Studio-Beleg nennen other, der Nachweis-3-Beleg digest.
  fails(run(t, { issueBody: `Abbild x@${other} prüfen.`,
    comments: [comment(studioEvidence(studioJson({ digest: other }))), comment(n3Evidence())] }),
  new RegExp(`kandidat_digest im Beleg \\(${digest}\\) entspricht nicht`));
});

test('falscher Commit → Exit 1', (t) => {
  const wrong = '1'.repeat(40);
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ commit: wrong })))] }),
    new RegExp(`geprüfter Commit ist ${wrong}, verlangt ist ${COMMIT}`));
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ commit: null })))] }), /geprüfter Commit ist fehlt/);
  // Commit und erwarteter Commit gemeinsam verändert: zählt trotzdem nicht, verlangt ist der feste Stand.
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ commit: wrong, commit_erwartet: wrong })))] }),
    new RegExp(`commit_erwartet im Beleg ist ${wrong}`));
});

test('falsche Prüfsumme (Beleg nach dem Rechnen verändert) → Exit 1', (t) => {
  const json = belegJson();
  const tampered = n3Evidence(json).replace(`"commit": "${COMMIT}"`, `"commit": "${'1'.repeat(40)}"`);
  fails(run(t, { comments: [studio, comment(tampered)] }), /sha256 passt nicht.*verändert/);
  fails(run(t, { comments: [studio, comment(n3Evidence(json, `${'d'.repeat(64)}  nachweis-3.json`))] }), /sha256 passt nicht/);
  fails(run(t, { comments: [studio, comment(`${MARKE}\n\`\`\`json\n${json}\`\`\`\n`)] }), /fehlt die sha256-Zeile/);
  fails(run(t, { comments: [studio, comment(n3Evidence(json, 'sha256: kaputt'))] }), /nicht das Format/);
  fails(run(t, { comments: [studio, comment(`${MARKE}\nnur Text\n`)] }), /fehlt der ```json-Block/);
});

test('sha256-Zeile: Dateiname frei (ohne Pfad), CRLF aus dem Web-Editor bleibt gültig', (t) => {
  const json = belegJson();
  for (const line of [`${sha(json)}  ergebnis.json`, `${sha(json)} *nachweis-3.json`]) {
    const r = run(t, { comments: [studio, comment(n3Evidence(json, line))] });
    assert.equal(r.status, 0, r.out);
  }
  fails(run(t, { comments: [studio, comment(n3Evidence(json, `${sha(json)}  /tmp/x/nachweis-3.json`))] }), /nicht das Format/);
  const crlf = run(t, { comments: [studio, comment(n3Evidence().replace(/\n/g, '\r\n'))] });
  assert.equal(crlf.status, 0, crlf.out);
});

test('Schema verletzt (Pflichtfeld fehlt oder falscher Typ) → Exit 1', (t) => {
  const cases: [Obj, RegExp][] = [
    [{ version: 2 }, /version/], [{ nachweis: undefined }, /nachweis/], [{ commit_erwartet: undefined }, /commit_erwartet/],
    [{ kandidat_digest: 42 }, /kandidat_digest/], [{ commit: 7 }, /commit \(/], [{ ergebnis: true }, /ergebnis/],
    [{ faelle: 'alle' }, /faelle/], [{ testreihen: undefined }, /testreihen/],
    [{ faelle: [{ ...fall('V positiv', 'Verify-SHA', 'positiv'), name: undefined }] }, /faelle\[\]/],
    [{ testreihen: [reihe({ tests: '12' })] }, /testreihen\[\]/],
  ];
  for (const [over, diagnosis] of cases) {
    const r = run(t, { comments: [studio, comment(n3Evidence(belegJson(over)))] });
    fails(r, /verletzt das Schema/);
    assert.match(r.stderr, diagnosis);
  }
  fails(run(t, { comments: [studio, comment(n3Evidence('{"version": 1, kaputt\n'))] }), /kein lesbares JSON/);
});

test('kein Kommentar mit Nachweis-3-Marke, oder nur von einem fremden Nutzer → Exit 1', (t) => {
  fails(run(t, { comments: [studio] }), /kein Kommentar von Budricks mit der Marke .*Beleg fehlt/);
  fails(run(t, { comments: [studio, comment('Nachweis 3 grün, glaubt mir.')] }), /Beleg fehlt/);
  const r = run(t, { comments: [studio, comment(n3Evidence(), undefined, 'mallory')] });
  fails(r, /Beleg fehlt/);
  assert.match(r.stderr, /fremder Autoren ignoriert: mallory/);
  // Die Image-Check-Marke allein ist kein Nachweis-3-Beleg.
  fails(run(t, { comments: [studio, comment(n3Evidence().replace(MARKE, studioMarker), '2026-12-13T08:00:00Z')] }), /Beleg fehlt/);
});

test('Studio-Beleg fehlt oder ist ungültig/rot → Exit 1', (t) => {
  fails(run(t, { comments: [comment(n3Evidence())] }), /Studio-Beleg fehlt oder ist ungültig/);
  fails(run(t, { comments: [comment(studioEvidence(studioJson(), 'd'.repeat(64))), comment(n3Evidence())] }), /Studio-Beleg.*sha256 passt nicht/);
  fails(run(t, { comments: [comment(studioEvidence(studioJson({ result: 'fail' }))), comment(n3Evidence())] }), /Studio-Beleg.*Gesamtergebnis/);
  fails(run(t, { comments: [comment(studioEvidence(studioJson({ platform: 'linux/amd64' }))), comment(n3Evidence())] }), /Studio-Beleg.*Plattform/);
  fails(run(t, { comments: [comment(studioEvidence(), undefined, 'mallory'), comment(n3Evidence())] }), /Studio-Beleg fehlt/);
});

test('roter Fall, rote Testreihe oder rotes Gesamtergebnis im Beleg → Exit 1', (t) => {
  const faelle = (belegObj().faelle as Obj[]).map((f, i) => i === 1 ? { ...f, ergebnis: 'rot', exitcode: 1, grund: 'durchgelassen' } : f);
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ faelle })))] }), /Fälle nicht grün: V falscher SHA \(rot\)/);
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ testreihen: [reihe({ ergebnis: 'rot', fail: 1 })] })))] }),
    /Testreihen nicht grün: image\/openai \(rot\)/);
  // Als grün gemeldete Testreihe mit verletzter Zählung (übersprungen, kein Test, Exit ≠ 0, Zählung fehlt).
  for (const bad of [reihe({ skipped: 1 }), reihe({ tests: 0, pass: 0 }), reihe({ exit_code: 1 }), reihe({ todo: 1 }),
    reihe({ tests: null, pass: null, fail: null, skipped: null, cancelled: null, todo: null })]) {
    fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ testreihen: [bad] })))] }), /Grün-Regel/);
  }
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ ergebnis: 'rot' })))] }), /Gesamtergebnis ist 'rot'/);
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ ergebnis: 'pass' })))] }), /Gesamtergebnis ist 'pass'/);
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ faelle: [] })))] }), /keine Fälle/);
  fails(run(t, { comments: [studio, comment(n3Evidence(belegJson({ testreihen: [] })))] }), /keine Testreihen/);
});

test('Aufrufe und gh-Fehler: --repo statt $REPO, fehlende Issue-Nummer → 2, gh-Fehler → 2', (t) => {
  assert.equal(run(t, { env: { REPO: '' } }, ['30', '--repo', 'Budricks/software-factory']).status, 0);
  assert.equal(run(t, {}, []).status, 2);
  assert.equal(run(t, { env: { REPO: '' } }).status, 2);
  assert.equal(run(t, {}, ['30', '--gruen']).status, 2);
  // gh-Fehler beim Studio-Beleg und beim Nachweis-3-Beleg (Kommentare) ergeben Exit 2, nie 0.
  assert.equal(run(t, { ghFails: 'issues/30' }).status, 2);
  assert.equal(run(t, { ghFails: 'comments' }).status, 2);
});

test('Erwarteter Commit im Prüfer stimmt mit der Läufer-Prüfung überein', () => {
  assert.match(readFileSync(command, 'utf8'), new RegExp(`^EXPECTED_COMMIT='${COMMIT}'$`, 'm'));
});

test('Befehl ist im Job-Image verfügbar wie factory-image-check und läuft unter Bash 3.2 (kein mapfile/readarray)', () => {
  accessSync(command, constants.X_OK);
  const dockerfile = readFileSync(join(root, 'image', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY image\/bin\/ \/usr\/local\/bin\//);
  assert.match(dockerfile, /chmod a\+rx \/usr\/local\/bin\/factory-\*/);
  assert.equal(spawnSync('bash', ['-n', command]).status, 0);
  const hits = readFileSync(command, 'utf8').split('\n')
    .filter((line) => !/^\s*#/.test(line) && /\b(mapfile|readarray|declare -A|local -n)\b/.test(line));
  assert.deepEqual(hits, []);
});

// ---------- Echte Ausgabe der Läufer-Prüfung mit dem Kommentar-Bau aus der Doku ----------
const runbook = readFileSync(join(root, 'docs', 'studio-image-check.md'), 'utf8');
const n3Section = runbook.split(/^## /m).find((s) => /^Nachweis 3/.test(s)) ?? '';
const buildBlock = [...n3Section.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]).find((b) => b.includes(MARKE));
const commitDa = spawnSync('git', ['cat-file', '-e', `${COMMIT}^{commit}`], { cwd: root }).status === 0;

function realEvidence(t: { after: (fn: () => void) => void }, extra: string[] = []) {
  assert.ok(buildBlock, 'Doku: Bash-Block für den Nachweis-3-Kommentar');
  const out = mkdtempSync(join(tmpdir(), 'nachweis3-echt-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const lauf = spawnSync(process.execPath, ['--experimental-strip-types', join(root, 'scripts', 'laeufer-pruefung.ts'),
    join(out, 'nachweis-3.json'), '--kandidat-digest', digest, ...extra],
  { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  const made = spawnSync('bash', ['-euo', 'pipefail', '-c', buildBlock!], { cwd: out, encoding: 'utf8', env: { ...process.env, OUT: out } });
  assert.equal(made.status, 0, made.stderr);
  return { lauf, body: readFileSync(join(out, 'nachweis-3-kommentar.md'), 'utf8') };
}

test('mit der Läufer-Prüfung erzeugter grüner Beleg (Postformat aus der Doku) wird als gültig erkannt',
  { skip: commitDa ? false : `Commit ${COMMIT} fehlt in diesem Klon (git fetch origin ${COMMIT})` }, (t) => {
    const { lauf, body } = realEvidence(t);
    assert.equal(lauf.status, 0, lauf.stdout + lauf.stderr);
    const r = run(t, { comments: [studio, comment(body)] });
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /8\/8 Fälle grün/);
    assert.match(r.stdout, /1\/1 Testreihen grün/);
    // Gegenprobe mit echter Ausgabe: ein anderer Kandidat im Ticket ist rot.
    fails(run(t, { issueBody: `x@${other}`, comments: [comment(studioEvidence(studioJson({ digest: other }))), comment(body)] }),
      /kandidat_digest im Beleg/);
  });

test('mit der Läufer-Prüfung erzeugter roter Beleg (Commit fehlt) wird gelesen und als rot abgelehnt', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'nachweis3-leer-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'x'));
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  const { lauf, body } = realEvidence(t, ['--repo', repo]);
  assert.equal(lauf.status, 1, lauf.stdout + lauf.stderr);
  // Schema und Prüfsumme passen; abgelehnt wird wegen des fehlenden Commits.
  const r = run(t, { comments: [studio, comment(body)] });
  fails(r, /geprüfter Commit ist fehlt/);
  assert.doesNotMatch(r.stderr, /Schema|sha256 passt nicht/);
});
