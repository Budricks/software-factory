import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkSources, dockerfilePin, formatReport, parseSources, reportExitCode, type Source } from './check-upstreams.ts';

const BASE = 'a'.repeat(40), HEAD = 'b'.repeat(40), PIN = 'c'.repeat(40);
const source: Source = { id: 'test', repository: 'owner/repo', ref: 'main', kind: 'fork-base', baseline: BASE };
const diff = (status = 'ahead', ahead_by = 2, behind_by = 0, files: unknown[] = [{ filename: 'src/main.ts' }]) => ({ status, ahead_by, behind_by, files });
const api = (comparison: unknown, head = HEAD) => async (endpoint: string): Promise<unknown> => endpoint.includes('/commits/') ? { sha: head } : comparison;

test('Fixiert Herstellerzweig zuerst auf SHA; Vergleich bleibt auch bei inzwischen verändertem main stabil', async () => {
  const calls: string[] = [];
  const report = await checkSources([source], async endpoint => {
    calls.push(endpoint);
    return calls.length === 1 ? { sha: HEAD } : diff();
  }, '', new Date('2026-12-06T12:00:00Z'));
  assert.deepEqual(calls, [`repos/owner/repo/commits/main`, `repos/owner/repo/compare/${BASE}...${HEAD}`]);
  assert.equal(report.results[0].status, 'updates-available');
  assert.equal(report.results[0].ahead, 2);
  assert.equal(report.results[0].compareUrl, `https://github.com/owner/repo/compare/${BASE}...${HEAD}`);
  assert.equal(reportExitCode(report), 0);
  assert.equal(report.installationEvidence, false);
});

test('Gleiche Vergleichsbasis ist aktuell, ohne damit eine Installation zu behaupten', async () => {
  const report = await checkSources([source], api(diff('identical', 0, 0, []), BASE), '');
  assert.equal(report.results[0].status, 'current');
  assert.match(formatReport(report), /kein Installationsnachweis/);
  assert.match(formatReport(report), /kein Nachweis des laufenden Runners/);
});

test('Zurückgesetzte und divergierte Historie verlangen Aufmerksamkeit statt grüner Updatezusage', async () => {
  for (const comparison of [diff('behind', 0, 2), diff('diverged', 3, 2)]) {
    const report = await checkSources([source], api(comparison), '');
    assert.equal(report.results[0].status, 'history-changed');
    assert.equal(reportExitCode(report), 1);
  }
});

test('API-Fehler, fehlende Basis und fehlerhafte Antworten bleiben unbekannt; Rohfehler erscheinen nirgends', async () => {
  const secret = 'GEHEIMER-ROHFEHLER';
  const cases = [
    async () => { throw new Error(secret); },
    api(null), api({ message: 'Not Found', secret }), api('invalid-json'), api(diff('identical', 0, 0)),
    api(diff('ahead', 0, 0)), api(diff('ahead', -1, 0)), api(diff('diverged', 1, 0)),
    api(diff('ahead', 1.5, 0)), api(diff('ahead', 1, 0, [null])), api(diff(), 'main'),
  ];
  for (const get of cases) {
    const report = await checkSources([source], get, '');
    assert.equal(report.results[0].status, 'unknown');
    assert.equal(reportExitCode(report), 1);
    assert.ok(!JSON.stringify(report).includes(secret));
  }
});

test('Fehler einer Quelle verhindern nicht die Bestandsaufnahme anderer Quellen', async () => {
  const other = { ...source, id: 'other', repository: 'owner/other' };
  const report = await checkSources([source, other], async endpoint => {
    if (endpoint.startsWith('repos/owner/repo/')) throw new Error('Zugang gesperrt');
    return api(diff())(endpoint);
  }, '');
  assert.deepEqual(report.results.map(r => r.status), ['unknown', 'updates-available']);
  assert.equal(reportExitCode(report), 1);
});

test('Pocock-Basis stammt aus genau einem vollständigen Dockerfile-Pin', async () => {
  const s: Source = { ...source, kind: 'build-pin', baseline: 'dockerfile:MATT_SKILLS_REF' };
  const report = await checkSources([s], api(diff()), `ARG MATT_SKILLS_REF=${PIN}\n`);
  assert.equal(report.results[0].baseline, PIN);
  assert.match(report.results[0].basisMeaning, /Testkandidat/);
  for (const dockerfile of ['', 'ARG MATT_SKILLS_REF=main', `ARG MATT_SKILLS_REF=${PIN}\nARG MATT_SKILLS_REF=${BASE}`, `ARG MATT_SKILLS_REF=${PIN}; echo secret`]) {
    let called = false;
    const r = await checkSources([s], async () => { called = true; return {}; }, dockerfile);
    assert.equal(r.results[0].status, 'unknown'); assert.equal(called, false);
    assert.throws(() => dockerfilePin(dockerfile));
  }
});

test('Referenzbestände nennen unbekannte Importfassung und sind keine installierten Updates', async () => {
  const report = await checkSources([
    { ...source, kind: 'reference-only' },
    { ...source, id: 'template', kind: 'template-only' },
  ], api(diff('identical', 0, 0, []), BASE), '');
  assert.match(report.results[0].basisMeaning, /ursprünglicher Import-Commit.*unbekannt/);
  assert.match(report.results[1].basisMeaning, /bestehende Projekte werden dadurch nicht aktualisiert/);
});

test('Expliziter Pocock-Vergleich überschreibt nur diese Quelle und benennt die Herkunft ehrlich', async () => {
  const pocock: Source = { ...source, id: 'pocock', kind: 'build-pin', baseline: 'dockerfile:MATT_SKILLS_REF' };
  const report = await checkSources([source, pocock], api(diff()), `ARG MATT_SKILLS_REF=${PIN}`, new Date(), BASE);
  assert.equal(report.results[0].baselineSource, 'manifest');
  assert.equal(report.results[1].baselineSource, 'explicit');
  assert.equal(report.results[1].baseline, BASE);
  assert.match(report.results[1].basisMeaning, /Explizit übergebener.*kein Installationsnachweis/);
  await assert.rejects(checkSources([pocock], api(diff()), '', new Date(), 'main'));
  await assert.rejects(checkSources([source], api(diff()), '', new Date(), BASE));
});

test('GitHub-Dateilimit wird sichtbar; fremde Dateinamen führen keine Terminalsteuerung aus', async () => {
  const files = Array.from({ length: 300 }, (_, i) => ({ filename: `${i}.ts` }));
  files[0].filename = 'name\n\u001b[31m';
  const report = await checkSources([source], api(diff('ahead', 20, 0, files)), '');
  assert.equal(report.results[0].filesPossiblyIncomplete, true);
  const text = formatReport(report);
  assert.match(text, /möglicherweise unvollständig/);
  assert.ok(!text.includes('\u001b')); assert.ok(text.includes('\\u001b'));
  assert.match(text, /Weitere Dateinamen/);
});

test('Ungültige Quellen und Shell-/Pfadinhalte werden vor dem ersten API-Aufruf abgewiesen', async () => {
  for (const bad of [
    { ...source, repository: 'owner/repo;touch /tmp/x' },
    { ...source, repository: 'https://github.com/owner/repo' },
    { ...source, ref: '../secrets' }, { ...source, ref: 'main?token=value' },
    { ...source, baseline: 'main' }, { ...source, kind: 'installed' },
    { ...source, id: '--help' }, { ...source, baseline: 'dockerfile:MATT_SKILLS_REF' },
  ]) {
    let called = false;
    await assert.rejects(checkSources([bad as Source], async () => { called = true; return {}; }, ''));
    assert.equal(called, false);
  }
  assert.throws(() => parseSources({ schemaVersion: 1, sources: [source, source] }));
  assert.throws(() => parseSources({ schemaVersion: 1, sources: [] }));
});

function cliFixture(mode: 'ok' | 'invalid-json' | 'failure') {
  const root = mkdtempSync(join(tmpdir(), 'sf-upstream-cli-'));
  for (const d of ['scripts', 'image', 'bin']) mkdirSync(join(root, d));
  copyFileSync(join(import.meta.dirname, 'check-upstreams.ts'), join(root, 'scripts/check-upstreams.ts'));
  writeFileSync(join(root, 'upstream-sources.json'), JSON.stringify({ schemaVersion: 1, sources: [source] }));
  writeFileSync(join(root, 'image/Dockerfile'), 'FROM unused\n');
  writeFileSync(join(root, 'bin/gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(root, 'calls'))}, JSON.stringify(args)+'\\n');
if (JSON.stringify(args.slice(0,3)) !== JSON.stringify(['api','--method','GET'])) process.exit(9);
if (${JSON.stringify(mode)} === 'failure') { console.error('GEHEIMER-ROHFEHLER'); process.exit(1); }
if (${JSON.stringify(mode)} === 'invalid-json') { console.log('GEHEIMER-ROHFEHLER'); process.exit(0); }
console.log(JSON.stringify(args[3].includes('/commits/') ? {sha:${JSON.stringify(HEAD)}} : ${JSON.stringify(diff())}));
`);
  chmodSync(join(root, 'bin/gh'), 0o755);
  return { root, run: (args: string[]) => spawnSync(process.execPath, [join(root, 'scripts/check-upstreams.ts'), ...args], {
    encoding: 'utf8', env: { PATH: `${join(root, 'bin')}:${dirname(process.execPath)}:${process.env.PATH}`, HOME: root },
  }) };
}

test('Vollständige CLI nutzt nur gh api GET und liefert JSON mit Updatehinweis', () => {
  const { root, run } = cliFixture('ok');
  const before = readFileSync(join(root, 'upstream-sources.json'), 'utf8');
  const result = run(['--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).results[0].status, 'updates-available');
  const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 2);
  for (const call of calls) assert.deepEqual(call.slice(0, 3), ['api', '--method', 'GET']);
  assert.equal(readFileSync(join(root, 'upstream-sources.json'), 'utf8'), before);
});

test('CLI meldet nicht lesbare API und kaputtes JSON mit Exit 1 ohne rohe stderr/stdout-Inhalte', () => {
  for (const mode of ['failure', 'invalid-json'] as const) {
    const result = cliFixture(mode).run(['--json']);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).results[0].status, 'unknown');
    assert.ok(!(result.stdout + result.stderr).includes('GEHEIMER-ROHFEHLER'));
  }
});

test('CLI akzeptiert keine zusätzlichen Optionen', () => {
  const result = cliFixture('ok').run(['--install']);
  assert.equal(result.status, 2); assert.match(result.stderr, /Aufruf/);
});

test('CLI validiert --pocock-ref und übergibt den expliziten Stand statt des Dockerfile-Pins', () => {
  const { root, run } = cliFixture('ok');
  writeFileSync(join(root, 'upstream-sources.json'), JSON.stringify({ schemaVersion: 1, sources: [
    { ...source, id: 'pocock', kind: 'build-pin', baseline: 'dockerfile:MATT_SKILLS_REF' },
  ] }));
  const result = run(['--pocock-ref', BASE, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).results[0].baselineSource, 'explicit');
  for (const args of [['--pocock-ref'], ['--pocock-ref', 'main'], ['--json', '--json'], ['--pocock-ref', BASE, '--pocock-ref', PIN]])
    assert.equal(run(args).status, 2);
});
