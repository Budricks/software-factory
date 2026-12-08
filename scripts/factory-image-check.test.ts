// Auswertung des Image-Check-Belegs im Ticket (image/bin/factory-image-check), mit simuliertem gh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const command = new URL('../image/bin/factory-image-check', import.meta.url).pathname;
const digest = `sha256:${'a'.repeat(64)}`;
const commit = '0123456789abcdef0123456789abcdef01234567';
const marker = '<!-- software-factory:image-check -->';

type Result = Record<string, unknown>;

function resultJson(overrides: Result = {}): string {
  // Wie studio-image-check.sh: jq-Ausgabe, eingerückt, mit abschließendem Newline; Zusatzfelder je Check erlaubt.
  return JSON.stringify({
    format: 1, image: `factory30-candidate@${digest}`, digest, platform: 'linux/arm64',
    timestamp: '2026-12-08T10:00:00Z', script_commit: commit,
    checks_file: { path: 'checks/30.json', sha256: 'c'.repeat(64) }, result: 'pass',
    checks: [
      { name: 'node-version', exit_code: 0, result: 'pass', output: 'v22.1.0\n', output_truncated: false, expect: 'pass' },
      { name: 'kein-netz', exit_code: 1, result: 'pass', output: '', output_truncated: false, expect: 'fail', builtin: true },
    ],
    ...overrides,
  }, null, 2) + '\n';
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

// Kommentarformat für den Betreiber: Marke, ```json-Block mit result.json, Inhalt von result.json.sha256.
function evidence(json = resultJson(), hash = sha(json)): string {
  return `${marker}\n\`\`\`json\n${json}\`\`\`\n${hash}  result.json\n`;
}

type Comment = { login: string; body: string; created_at: string };
const comment = (body: string, created_at = '2026-12-08T11:00:00Z', login = 'Budricks'): Comment =>
  ({ login, body, created_at });

type Setup = { issueBody?: string; comments?: Comment[]; compare?: string; env?: Record<string, string> };

function run(t: { after: (fn: () => void) => void }, setup: Setup = {}, args = ['37']) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-image-check-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const issue = { number: 37, body: setup.issueBody ?? `Abbild \`factory30-candidate@${digest}\` (linux/arm64) prüfen.` };
  const comments = (setup.comments ?? [comment(evidence())]).map((c, i) =>
    ({ id: i + 1, user: { login: c.login }, body: c.body, created_at: c.created_at }));
  writeFileSync(join(dir, 'issue.json'), JSON.stringify(issue));
  // Zwei Seiten wie bei gh api --paginate (aneinandergehängte Arrays).
  writeFileSync(join(dir, 'comments.json'),
    JSON.stringify(comments.slice(0, 1)) + JSON.stringify(comments.slice(1)));
  writeFileSync(join(dir, 'gh'), `#!/bin/bash
set -eu
printf 'gh %s\\n' "$*" >> "${dir}/trace"
case "$*" in
  'api repos/Budricks/software-factory/issues/37') cat "${dir}/issue.json";;
  'api --paginate repos/Budricks/software-factory/issues/37/comments') cat "${dir}/comments.json";;
  'api repos/Budricks/software-factory') echo '{"owner":{"login":"Budricks"},"default_branch":"main"}';;
  'api repos/Budricks/software-factory/compare/main...'*)
    case "\${COMPARE:-behind}" in
      404) echo 'gh: Not Found (HTTP 404)' >&2; exit 1;;
      *) printf '{"status":"%s"}\\n' "\${COMPARE:-behind}";;
    esac;;
  *) echo "unerwarteter gh-Aufruf: $*" >&2; exit 97;;
esac
`, { mode: 0o700 });
  const result = spawnSync('bash', [command, ...args], { encoding: 'utf8', env: {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, REPO: 'Budricks/software-factory',
    COMPARE: setup.compare ?? 'behind', ...setup.env,
  } });
  return { ...result, out: result.stdout + result.stderr };
}

test('gültiger, grüner Beleg → Exit 0 mit Zusammenfassung', (t) => {
  const r = run(t);
  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, new RegExp(digest));
  assert.match(r.stdout, /linux\/arm64/);
  assert.match(r.stdout, new RegExp(commit));
  assert.match(r.stdout, /node-version: pass/);
  assert.match(r.stdout, /kein-netz: pass/);
  assert.match(r.stdout, /2\/2 Checks grün/);
});

function fails(r: { status: number | null; stdout: string; stderr: string; out: string }, diagnosis: RegExp) {
  assert.equal(r.status, 1, r.out);
  assert.match(r.stderr, diagnosis);
  assert.doesNotMatch(r.stdout, /Image-Check grün/);
}

test('fehlender Beleg → Exit 1 mit Diagnose', (t) => {
  fails(run(t, { comments: [comment('Sieht gut aus, Test bestanden.')] }), /kein Kommentar von Budricks mit der Marke .*Beleg fehlt/);
  fails(run(t, { comments: [] }), /Beleg fehlt/);
});

test('fremder Autor wird ignoriert, auch wenn sein Beleg neuer ist', (t) => {
  const forged = evidence(resultJson({ digest: `sha256:${'f'.repeat(64)}` }));
  const r = run(t, { comments: [comment(evidence(), '2026-12-08T10:00:00Z'), comment(forged, '2026-12-08T12:00:00Z', 'mallory')] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.stderr, /fremder Autoren ignoriert: mallory/);
  fails(run(t, { comments: [comment(evidence(), undefined, 'mallory')] }), /Beleg fehlt/);
});

test('bei mehreren Belegen des Eigentümers gilt der neueste', (t) => {
  const red = evidence(resultJson({ result: 'fail', checks: [{ name: 'node-version', exit_code: 1, result: 'fail', output: '', output_truncated: false }] }));
  fails(run(t, { comments: [comment(evidence(), '2026-12-08T10:00:00Z'), comment(red, '2026-12-08T12:00:00Z')] }), /Ergebnis rot.*node-version \(fail\)/);
  const r = run(t, { comments: [comment(red, '2026-12-08T10:00:00Z'), comment(evidence(), '2026-12-08T12:00:00Z')] });
  assert.equal(r.status, 0, r.out);
});

test('falscher Digest → Exit 1 mit beiden Digests in der Diagnose', (t) => {
  const other = `sha256:${'b'.repeat(64)}`;
  fails(run(t, { comments: [comment(evidence(resultJson({ digest: other })))] }),
    new RegExp(`Digest im Beleg \\(${other}\\) entspricht nicht dem Digest im Ticket \\(${digest}\\)`));
});

test('Issue-Text ohne oder mit mehreren verschiedenen Digests → Exit 1', (t) => {
  fails(run(t, { issueBody: 'Kein Digest hier.' }), /kein Digest/);
  fails(run(t, { issueBody: `${digest} und sha256:${'b'.repeat(64)}` }), /mehrere verschiedene Digests/);
  const r = run(t, { issueBody: `${digest}\nnochmal: x@${digest}` });
  assert.equal(r.status, 0, r.out);
});

test('manipulierte sha256 oder verändertes result.json → Exit 1', (t) => {
  fails(run(t, { comments: [comment(evidence(resultJson(), 'd'.repeat(64)))] }), /sha256 passt nicht.*verändert/);
  const tampered = evidence().replace('"exit_code": 1', '"exit_code": 0');
  fails(run(t, { comments: [comment(tampered)] }), /sha256 passt nicht/);
  fails(run(t, { comments: [comment(`${marker}\n\`\`\`json\n${resultJson()}\`\`\`\n`)] }), /fehlt die sha256-Zeile/);
  fails(run(t, { comments: [comment(`${marker}\n\`\`\`json\n${resultJson()}\`\`\`\nsha256: kaputt\n`)] }), /nicht das Format/);
});

test('Beleg aus dem Web-Editor mit CRLF-Zeilenenden bleibt gültig', (t) => {
  const r = run(t, { comments: [comment(evidence().replace(/\n/g, '\r\n'))] });
  assert.equal(r.status, 0, r.out);
});

test('Skript-Commit nicht im Standard-Branch → Exit 1', (t) => {
  fails(run(t, { compare: 'ahead' }), /nicht im Standard-Branch main .*Vergleich: ahead/);
  fails(run(t, { compare: 'diverged' }), /Vergleich: diverged/);
  fails(run(t, { compare: '404' }), /unbekannt/);
  assert.equal(run(t, { compare: 'identical' }).status, 0);
  fails(run(t, { comments: [comment(evidence(resultJson({ script_commit: 'main' })))] }), /keine vollständige Commit-ID/);
});

test('rotes Gesamtergebnis oder roter Einzelcheck → Exit 1', (t) => {
  fails(run(t, { comments: [comment(evidence(resultJson({ result: 'fail' })))] }), /Gesamtergebnis ist 'fail'/);
  const oneRed = resultJson({ checks: [
    { name: 'a', exit_code: 0, result: 'pass', output: '', output_truncated: false },
    { name: 'kein-netz', exit_code: 0, result: 'fail', output: '', output_truncated: false, expect: 'fail' },
  ] });
  fails(run(t, { comments: [comment(evidence(oneRed))] }), /Ergebnis rot.*kein-netz \(fail\)/);
  fails(run(t, { comments: [comment(evidence(resultJson({ checks: [] })))] }), /keine Checks/);
});

test('unlesbares JSON oder fremdes Format → Exit 1', (t) => {
  fails(run(t, { comments: [comment(evidence('{"format": 1, kaputt\n'))] }), /kein lesbares JSON/);
  fails(run(t, { comments: [comment(evidence(resultJson({ format: 2 })))] }), /nicht das erwartete Format 1/);
  fails(run(t, { comments: [comment(`${marker}\nnur Text\n`)] }), /fehlt der ```json-Block/);
});

test('Aufrufe: --repo statt $REPO, fehlende Issue-Nummer', (t) => {
  assert.equal(run(t, { env: { REPO: '' } }, ['37', '--repo', 'Budricks/software-factory']).status, 0);
  assert.equal(run(t, {}, []).status, 2);
  assert.equal(run(t, { env: { REPO: '' } }).status, 2);
});

test('Befehl ist im Job-Image verfügbar wie die übrigen factory-*-Werkzeuge', () => {
  accessSync(command, constants.X_OK);
  const dockerfile = readFileSync(new URL('../image/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /COPY image\/bin\/ \/usr\/local\/bin\//);
  assert.match(dockerfile, /chmod \+x \/usr\/local\/bin\/factory-\*/);
  assert.equal(spawnSync('bash', ['-n', command]).status, 0);
});
