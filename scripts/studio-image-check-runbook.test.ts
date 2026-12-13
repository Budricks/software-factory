// Runbook docs/studio-image-check.md und Abnahme-Hinweis (#37/#41): Beispiel-Prüfdatei und Kommentar-Bau aus dem Runbook
// laufen gegen das echte Skript bzw. den echten Hilfsbefehl (docker, git und gh simuliert); kein Runner-Code ruft das Studio-Skript auf.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root = new URL('..', import.meta.url).pathname;
const runbook = readFileSync(join(root, 'docs', 'studio-image-check.md'), 'utf8');
const script = join(root, 'scripts', 'studio-image-check.sh');
const helper = join(root, 'image', 'bin', 'factory-image-check');
const marker = '<!-- software-factory:image-check -->';
const commit = '0123456789abcdef0123456789abcdef01234567';
const digest = `sha256:${'a'.repeat(64)}`;
const ref = `factory30-candidate@${digest}`;

const blocks = (lang: string) =>
  [...runbook.matchAll(new RegExp('^```' + lang + '\\n([\\s\\S]*?)^```$', 'gm'))].map((m) => m[1]);

function exampleChecks(): { version: number; checks: Record<string, unknown>[] } {
  const found = blocks('json').map((b) => { try { return JSON.parse(b); } catch { return null; } })
    .filter((j) => j && j.version === 1 && Array.isArray(j.checks));
  assert.equal(found.length, 1, 'genau eine Beispiel-Prüfdatei (```json mit version 1) im Runbook');
  return found[0];
}

// Lässt das echte Studio-Skript mit der Beispiel-Prüfdatei laufen; docker, git und id sind simuliert.
// Container ctr-<n> gehört zu Check n; Negativfälle (expect "fail") scheitern mit Exit 1.
function runExample(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-image-check-runbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), repo = join(dir, 'repo'), out = join(dir, 'ergebnis');
  mkdirSync(bin);
  mkdirSync(join(repo, 'checks'), { recursive: true });
  const spec = exampleChecks();
  const checksFile = join(repo, 'checks', '30.json');
  writeFileSync(checksFile, JSON.stringify(spec, null, 2) + '\n');
  const failing = spec.checks.map((c, i) => (c.expect === 'fail' && !c.builtin ? i + 1 : 0)).filter(Boolean);
  const mock = (name: string, code: string) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${code}\n`, { mode: 0o700 });
  mock('git', `case "$3 \${4:-}" in
  'rev-parse HEAD') echo ${commit};;
  'rev-parse --show-toplevel') echo '${repo}';;
  'status '*) ;;
  'ls-files --error-unmatch') ;;
  *) exit 9;;
esac`);
  mock('docker', `[[ "$1 $2" == '--context colima-factory' ]] || exit 99; shift 2
printf 'docker %s\\n' "$*" >> '${dir}/trace'
case "$1" in
  image)
    [[ "$5" == '${ref}' ]] || { echo "No such image: $5" >&2; exit 1; }
    echo '{"Id":"sha256:${'b'.repeat(64)}","RepoDigests":["${ref}"],"Os":"linux","Architecture":"arm64"}';;
  create) n=$(cat '${dir}/n' 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > '${dir}/n'; echo "ctr-$n";;
  container) case " ${failing.join(' ')} " in *" \${!##ctr-} "*) echo 'exited 1';; *) echo 'exited 0';; esac;;
  logs) printf 'v22.1.0\\nRead-only file system\\n';;
  start|rm|kill|ps) ;;
  *) exit 97;;
esac`);
  mock('sleep', ':');
  mock('id', 'echo 501');
  writeFileSync(join(dir, 'trace'), '');
  const result = spawnSync('bash', [script, ref, checksFile, out], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  return { ...result, dir, out, spec, checksFile, trace: readFileSync(join(dir, 'trace'), 'utf8') };
}

test('Beispiel-Prüfdatei im Runbook hat Positiv- und Negativfälle und wird vom Skript akzeptiert', (t) => {
  const r = runExample(t);
  assert.ok(r.spec.checks.some((c) => !c.builtin && (c.expect ?? 'pass') === 'pass'), 'mindestens ein Positivfall');
  const negatives = r.spec.checks.filter((c) => c.expect === 'fail' && !c.builtin);
  assert.ok(negatives.length > 0, 'mindestens ein Negativfall im Container');
  for (const c of negatives) assert.ok('exit_code' in c || 'output_contains' in c, `${c.name}: belegtes Scheitern`);
  assert.ok(r.spec.checks.some((c) => c.builtin === 'wrong-digest'), 'eingebauter Negativfall falscher Digest');
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(readFileSync(join(r.out, 'result.json'), 'utf8'));
  assert.equal(json.result, 'pass');
  assert.deepEqual(json.checks.map((c: { name: string }) => c.name), r.spec.checks.map((c) => c.name));
  assert.match(r.trace, /docker create /);
});

test('Kommentar-Bau aus dem Runbook ergibt einen Beleg, den factory-image-check als grün auswertet', (t) => {
  const r = runExample(t);
  assert.equal(r.status, 0, r.stderr);
  const build = blocks('bash').filter((b) => b.includes(marker));
  assert.equal(build.length, 1, 'genau ein Bash-Block baut den Kommentar mit der Marke');
  assert.doesNotMatch(build[0], /\bgh\b/, 'Kommentar-Bau und Posten sind getrennte Schritte');
  const made = spawnSync('bash', ['-euo', 'pipefail', '-c', build[0]], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, OUT: r.out } });
  assert.equal(made.status, 0, made.stderr);
  const body = readFileSync(join(r.out, 'kommentar.md'), 'utf8');
  assert.equal(body.split('\n')[0], marker, 'Marke auf eigener erster Zeile');

  writeFileSync(join(r.dir, 'comments.json'), JSON.stringify([{ id: 1, user: { login: 'Budricks' }, body, created_at: '2026-12-08T11:00:00Z' }]));
  writeFileSync(join(r.dir, 'gh'), `#!/bin/bash
set -eu
case "$*" in
  'api repos/Budricks/software-factory/issues/30') echo '{"body":"Abbild \`${ref}\` (linux/arm64) prüfen."}';;
  'api --paginate repos/Budricks/software-factory/issues/30/comments') cat '${r.dir}/comments.json';;
  'api repos/Budricks/software-factory') echo '{"owner":{"login":"Budricks"},"default_branch":"main"}';;
  'api repos/Budricks/software-factory/compare/main...${commit}') echo '{"status":"behind"}';;
  'api repos/Budricks/software-factory/contents/checks/30.json?ref=${commit}')
    printf '{"encoding":"base64","content":"%s"}' "$(base64 -w 60 '${r.checksFile}' | sed 's/$/\\\\n/' | tr -d '\\n')";;
  *) echo "unerwarteter gh-Aufruf: $*" >&2; exit 97;;
esac`, { mode: 0o700 });
  const check = spawnSync('bash', [helper, '30', '--repo', 'Budricks/software-factory'], { encoding: 'utf8',
    env: { ...process.env, PATH: `${r.dir}:${process.env.PATH}` } });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /Image-Check grün/);
});

test('Runbook nennt Voraussetzungen, Befehle, Rückbau, Kommentar-Format und was nie gepostet wird', () => {
  for (const needed of ['colima-factory', '`jq`', 'bash scripts/studio-image-check.sh', 'result.json.sha256', marker,
    'factory-image-check', 'gh issue comment', 'checks/<ticket>.json']) {
    assert.ok(runbook.includes(needed), needed);
  }
  assert.match(runbook, /`jq` ab 1\.6/, 'Mindestversion jq');
  assert.match(runbook, /Prüfdatei[^.]*`checks\/<ticket>\.json`[^.]*gemergt/, 'Prüfdatei gehört nach checks/<ticket>.json und ist gemergt');
  assert.match(runbook, /rm -f -v/, 'Notrückbau entfernt auch anonyme Volumes');
  assert.doesNotMatch(runbook, /rm -f(?! -v)/);
  assert.match(runbook, /^## .*Rückbau/m);
  const never = runbook.split(/^## /m).find((s) => /^Was nie gepostet wird/.test(s));
  assert.ok(never, 'Abschnitt „Was nie gepostet wird“');
  for (const item of [/Umgebungswerte/, /Schlüssel/, /rohe Logs/i]) assert.match(never!, item);
  // Grenzen aus der Spec
  assert.match(runbook, /kein Einstiegspunkt des Runners/);
  for (const item of [/Caddy/, /Colima-Konfiguration/, /laufende(n)? Container/, /prune/]) assert.match(runbook, item);
});

test('Abnahme-Anweisungen verweisen auf factory-image-check; fehlender oder ungültiger Beleg zählt nie grün', () => {
  const sections: [string, string][] = [
    ['playbooks/factory.md', readFileSync(join(root, 'playbooks', 'factory.md'), 'utf8').split('## Phase „Abnahme"')[1]?.split(/^## /m)[0] ?? ''],
    ['workflows/pocock/playbook.md', readFileSync(join(root, 'workflows', 'pocock', 'playbook.md'), 'utf8').split('## Phase „Abnahme"')[1]?.split(/^## /m)[0] ?? ''],
    ['image/openai/accept.md', readFileSync(join(root, 'image', 'openai', 'accept.md'), 'utf8')],
  ];
  for (const [file, text] of sections) {
    assert.match(text, /`factory-image-check \$ISSUE`/, file);
    assert.match(text, /`factory-nachweis3-check \$ISSUE`/, file);
    assert.match(text, /fehlt der Beleg oder ist er ungültig[^.]*nicht bestanden/i, file);
    assert.match(text, /nie (als )?(bestanden|grün)/i, file);
  }
});

// Runner, Job-Image, Deploy und Agenten-Anweisungen: nur Kommentare dürfen das Studio-Skript erwähnen.
test('kein Runner-Code und keine Agenten-Anweisung ruft das Studio-Skript auf', () => {
  const files: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) { for (const e of readdirSync(p)) if (e !== 'node_modules') walk(join(p, e)); }
    else files.push(p);
  };
  for (const p of ['runner', 'image', 'deploy', 'playbooks', 'workflows', '.factory', 'setup.sh']) walk(join(root, p));
  const rel = files.map((f) => relative(root, f));
  for (const must of ['runner/main.ts', 'image/entrypoint.sh', 'image/bin/factory-image-check', 'deploy/software-factory.service', 'playbooks/factory.md']) {
    assert.ok(rel.includes(must), `${must} wird durchsucht`);
  }
  const hits = files.flatMap((f) => readFileSync(f, 'utf8').split('\n')
    .filter((line) => /studio-image-check\.sh/.test(line) && !/^\s*(#|\/\/)/.test(line))
    .map((line) => `${relative(root, f)}: ${line.trim()}`));
  assert.deepEqual(hits, []);
});

test('Runbook: Abschnitt root-Profil mit Schalter, Begründung der Capabilities, Zulässigkeit und was nie gepostet wird', () => {
  const section = runbook.split(/^## /m).find((s) => /^root-Profil/.test(s));
  assert.ok(section, 'Abschnitt „root-Profil“');
  assert.match(section!, /--root-profile/);
  assert.match(section!, /"profile": "root"/);
  assert.match(section!, /--cap-drop ALL/);
  assert.match(section!, /SETUID[^.]*SETGID[^.]*setpriv[^.]*pwuser/);
  assert.match(section!, /KILL[^.]*Arbeiter[^.]*Zeitüberschreitung[^.]*pwuser/);
  assert.match(section!, /genau/i);
  assert.match(section!, /gemergt/);
  assert.match(section!, /Betreiber/);
  assert.match(section!, /Studio/);
  assert.match(section!, /Platzhalter/);
  assert.match(section!, /PLATZHALTER-studio-image-check-kein-schluessel/);
  for (const item of [/Platzhalter-Kontext/, /Umgebungswerte/, /rohe Logs/i]) assert.match(section!, item);
  // Der Schalter steht nur im Runbook und im Skript, nie im Runner, Job-Image, Deploy oder in Agenten-Anweisungen.
  assert.match(runbook, /bash scripts\/studio-image-check\.sh --root-profile/);
});

test('kein Runner-Code und keine Agenten-Anweisung schaltet das root-Profil ein', () => {
  const files: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) { for (const e of readdirSync(p)) if (e !== 'node_modules') walk(join(p, e)); }
    else files.push(p);
  };
  for (const p of ['runner', 'image', 'deploy', 'playbooks', 'workflows', '.factory', 'setup.sh']) walk(join(root, p));
  const hits = files.filter((f) => readFileSync(f, 'utf8').includes('--root-profile')).map((f) => relative(root, f));
  assert.deepEqual(hits, []);
});

test('Runbook: Abschnitt zur Prüfdatei beschreibt die Check-Art Testreihe (#70)', () => {
  const section = runbook.split(/^## /m).find((s) => /^2\. Prüfdatei/.test(s));
  assert.ok(section, 'Abschnitt „2. Prüfdatei anlegen“');
  assert.match(section!, /\*\*Testreihe/);
  for (const needed of ['`test_suite`', '`test_files`', '`tests`', '`pass`', '`fail`', '`skipped`', '`cancelled`', '`todo`', '`exit_code`']) {
    assert.ok(section!.includes(needed), needed);
  }
  assert.match(section!, /vor dem (Redigieren und )?Kürzen/);
  assert.match(section!, /Zeitüberschreitung/);
  assert.match(section!, /fehlende Zusammenfassung/);
  assert.match(section!, /mindestens einem Test/);
});

test('Runbook: Pflichtsuiten für #30 (Entscheidung A in #49): Ort, tmpfs ohne noexec, Root-Skips namentlich mit Begründung', () => {
  // image/openai-worker/ im Abbild, image/openai/ im Worker gegen 8c8ad1b mit Commit und Digest im selben Beleg.
  assert.match(runbook, /image\/openai-worker\/.*im Abbild/);
  assert.match(runbook, /image\/openai\/.*im Worker.*8c8ad1b/);
  assert.match(runbook, /sha256:a7d9a38934ac9dd302cfe6cff592f281a50b05d6390ea30d22db340a95788fa1/);
  // Nur Testreihen bekommen /tmp ohne noexec, mit Begründung.
  assert.match(runbook, /Testreihen.*ohne `noexec`.*ausführbare/s);
  // Die beiden Root-Skips stehen namentlich und gelten als durch Nachweis 1 abgedeckt.
  for (const skip of [/phasen\.test\.ts[^\n]*Z\. 48[^\n]*Nachweis 1/, /nachbau-e2e\.test\.ts[^\n]*Z\. 53[^\n]*Nachweis 1/]) assert.match(runbook, skip);
});

test('Runbook Nachweis 3 (#102): Aufruf mit --kandidat-digest; Kommentar-Bau ergibt eigene Marke, json-Block und passende sha256-Zeile', async (t) => {
  const { MARKE } = await import('./laeufer-pruefung.ts');
  const section = runbook.split(/^## /m).find((s) => /^Nachweis 3/.test(s));
  assert.ok(section, 'Abschnitt „Nachweis 3“');
  assert.ok(!section!.includes(marker), 'keine Image-Check-Marke im Abschnitt Nachweis 3');
  assert.notEqual(MARKE, marker);
  const sectionBlocks = [...section!.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
  const run = sectionBlocks.filter((b) => b.includes('scripts/laeufer-pruefung.ts'));
  assert.equal(run.length, 1, 'genau ein Bash-Block führt die Läufer-Prüfung aus');
  assert.match(run[0], /--kandidat-digest sha256:[0-9a-f]{64}/);
  assert.match(section!, /`<64 hex>  <dateiname>`/);
  const build = sectionBlocks.filter((b) => b.includes(MARKE));
  assert.equal(build.length, 1, 'genau ein Bash-Block baut den Nachweis-3-Kommentar mit der eigenen Marke');
  assert.doesNotMatch(build[0], /\bgh\b/, 'Kommentar-Bau und Posten sind getrennte Schritte');

  // Echten (roten) Beleg erzeugen: leeres Repo ohne den erwarteten Commit, offline.
  const dir = mkdtempSync(join(tmpdir(), 'nachweis-3-runbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), out = join(dir, 'out');
  mkdirSync(repo);
  mkdirSync(out);
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  const lauf = spawnSync(process.execPath, ['--experimental-strip-types', join(root, 'scripts', 'laeufer-pruefung.ts'),
    join(out, 'nachweis-3.json'), '--repo', repo, '--kandidat-digest', digest], { encoding: 'utf8' });
  assert.equal(lauf.status, 1, lauf.stderr);

  const made = spawnSync('bash', ['-euo', 'pipefail', '-c', build[0]], { cwd: dir, encoding: 'utf8', env: { ...process.env, OUT: out } });
  assert.equal(made.status, 0, made.stderr);
  const lines = readFileSync(join(out, 'nachweis-3-kommentar.md'), 'utf8').split('\n');
  const start = lines.indexOf(MARKE);
  assert.ok(start >= 0, 'Marke auf eigener Zeile');
  assert.equal(lines[start + 1], '```json');
  const end = lines.indexOf('```', start + 2);
  assert.ok(end > start, 'json-Block geschlossen');
  // Wie factory-image-check: Zeilen des json-Blocks plus abschließendes Newline = exakte Bytes der Ergebnisdatei.
  const json = lines.slice(start + 2, end).join('\n') + '\n';
  assert.equal(json, readFileSync(join(out, 'nachweis-3.json'), 'utf8'));
  assert.equal(JSON.parse(json).kandidat_digest, digest);
  const hashLine = lines[end + 1];
  assert.match(hashLine, /^[0-9a-f]{64} {2}nachweis-3\.json$/);
  assert.equal(hashLine.slice(0, 64), createHash('sha256').update(json).digest('hex'));
});
