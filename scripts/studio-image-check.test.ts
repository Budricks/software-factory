import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const script = new URL('./studio-image-check.sh', import.meta.url).pathname;
const commit = '0123456789abcdef0123456789abcdef01234567';
const digest = `sha256:${'a'.repeat(64)}`;
const ref = `factory30-candidate@${digest}`;

const validChecks = {
  version: 1,
  checks: [
    { name: 'node-version', argv: ['node', '--version'], output_contains: 'v22' },
    { name: 'kein-schreibzugriff', argv: ['touch', '/etc/x'], expect: 'fail', output_contains: 'Read-only' },
    { name: 'falscher-digest', builtin: 'wrong-digest' },
  ],
};
const wrongDigestOnly = { name: 'falscher-digest', builtin: 'wrong-digest' };
// Kleinster gültiger Negativfall im Container: belegtes Scheitern über exit_code.
const negativeInContainer = { name: 'kein-schreibzugriff', argv: ['touch', '/etc/x'], expect: 'fail', exit_code: 1 };

type Env = Record<string, string>;

// Simuliertes docker: protokolliert jeden Aufruf, startet nie eine echte Laufzeit.
// Container heißen ctr-1, ctr-2, …; EXIT_<n>/OUT_<n> steuern Exitcode und Ausgabe.
const dockerMock = `[[ "$1 $2" == '--context colima-factory' ]] || exit 99; shift 2
printf 'docker %s\\n' "$*" >> "$TRACE"
case "$1" in
  image)
    [[ "$2 $3 $4" == 'inspect --format {{json .}}' ]] || exit 98
    [[ -z "\${INSPECT_FAIL:-}" ]] || exit 1
    if [[ "$5" != 'factory30-candidate@${digest}' && -z "\${WRONG_DIGEST_FOUND:-}" ]]; then
      echo "Error response from daemon: No such image: $5" >&2; exit 1
    fi
    [[ -z "\${WRONG_DIGEST_FOUND:-}" ]] || REPO_DIGESTS="[\\"$5\\"]"
    jq -cn --arg id "\${IMAGE_ID:-sha256:${'b'.repeat(64)}}" --argjson rd "\${REPO_DIGESTS:-[\\"factory30-candidate@${digest}\\"]}" \\
      --arg os "\${IMAGE_OS:-linux}" --arg arch "\${IMAGE_ARCH:-arm64}" \\
      '{Id: $id, RepoDigests: $rd, Os: $os, Architecture: $arch, Config: {Env: ["GEHEIM=nie-ausgeben"]}}';;
  create)
    n=$(cat "$TRACE.n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$TRACE.n"
    [[ "\${FAIL_CREATE:-}" != "ctr-$n" ]] || { echo "Error response from daemon: create ctr-$n" >&2; exit 1; }
    echo "ctr-$n";;
  start)
    [[ "\${FAIL_START:-}" != "$2" ]] || { echo "Error response from daemon: start $2" >&2; exit 1; }
    if [[ "\${TERM_AT:-}" == "$2" ]]; then kill -"\${SIGNAL:-TERM}" "$PPID"; fi;;
  container)
    v="EXIT_\${!##ctr-}"; s="STATE_\${!##ctr-}"; echo "\${!s:-exited} \${!v:-0}";;
  logs)
    v="OUT_\${!##ctr-}"; printf '%s' "\${!v:-v22.1.0}";;
  ps) printf '%s\\n' \${LEFTOVER:-};;
  rm|kill) ;;
  *) exit 97;;
esac`;

function fixture(t: { after: (fn: () => void) => void }, overrides: Env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-image-check-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const mock = (name: string, code: string) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${code}\n`, { mode: 0o700 });
  mock('git', `printf 'git %s\\n' "$*" >> "$TRACE"
case "$3 \${4:-}" in
  'rev-parse HEAD') echo "$TEST_COMMIT";;
  'rev-parse --show-toplevel') echo "$REPO_TOP";;
  'status '*) printf '%s' "\${DIRTY:-}";;
  'ls-files --error-unmatch') [[ -z "\${UNTRACKED:-}" ]] || { echo "error: pathspec did not match any file(s) known to git" >&2; exit 1; };;
  *) exit 9;;
esac`);
  mock('docker', dockerMock);
  mock('sleep', ':');
  mock('id', `[[ "$*" == -u ]] || exit 9; echo "\${OPERATOR_UID:-501}"`);
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'checks'), { recursive: true });
  const checksFile = join(repo, 'checks', '30.json');
  writeFileSync(checksFile, JSON.stringify(validChecks));
  const trace = join(dir, 'trace');
  const out = join(dir, 'ergebnis');
  return {
    dir, checksFile, out,
    writeChecks: (content: unknown) => writeFileSync(checksFile, typeof content === 'string' ? content : JSON.stringify(content)),
    run(args: string[]) {
      writeFileSync(trace, '');
      rmSync(`${trace}.n`, { force: true });
      const result = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, TRACE: trace, TEST_COMMIT: commit, REPO_TOP: repo, ...overrides,
      } });
      return { ...result, trace: readFileSync(trace, 'utf8') };
    },
  };
}

test('Shell-Syntax ist gültig (bash -n)', () => {
  const result = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('Referenz nur mit Tag wird vor jedem Docker-Aufruf abgelehnt', (t) => {
  for (const bad of ['factory30-candidate:latest', 'factory30-candidate', `factory30-candidate@sha256:${'a'.repeat(63)}`, `factory30-candidate@sha256:${'A'.repeat(64)}`]) {
    const f = fixture(t);
    const result = f.run([bad, f.checksFile, f.out]);
    assert.notEqual(result.status, 0, bad);
    assert.match(result.stderr, /Digest/);
    assert.doesNotMatch(result.trace, /docker/);
    assert.equal(existsSync(f.out), false);
  }
});

test('gültiger Lauf schreibt result.json mit passender sha256 und ohne Umgebungswerte', (t) => {
  const f = fixture(t, { EXIT_2: '1', OUT_2: 'touch: /etc/x: Read-only file system' });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const raw = readFileSync(join(f.out, 'result.json'));
  const sum = readFileSync(join(f.out, 'result.json.sha256'), 'utf8');
  assert.equal(sum, `${createHash('sha256').update(raw).digest('hex')}  result.json\n`);
  const json = JSON.parse(raw.toString());
  assert.equal(json.digest, digest);
  assert.equal(json.image, ref);
  assert.equal(json.platform, 'linux/arm64');
  assert.equal(json.script_commit, commit);
  assert.match(json.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(json.checks_file.path, 'checks/30.json');
  assert.equal(json.checks_file.sha256, createHash('sha256').update(readFileSync(f.checksFile)).digest('hex'));
  assert.equal(json.result, 'pass');
  assert.equal(json.root_profile, false);
  assert.deepEqual(json.checks, [
    { name: 'node-version', expect: 'pass', profile: 'nonroot', exit_code: 0, result: 'pass', output: 'v22.1.0', output_truncated: false },
    { name: 'kein-schreibzugriff', expect: 'fail', profile: 'nonroot', exit_code: 1, result: 'pass', output: 'touch: /etc/x: Read-only file system', output_truncated: false },
    { name: 'falscher-digest', expect: 'fail', builtin: 'wrong-digest', profile: 'none', exit_code: 1, result: 'pass',
      output: json.checks[2].output, output_truncated: false },
  ]);
  assert.match(json.checks[2].output, /No such image/);
  assert.doesNotMatch(raw.toString(), /GEHEIM|PATH|HOME/);
  assert.match(result.stdout, /Ergebnis: grün/);
});

test('jeder Containerlauf ist abgeschottet, ohne Socket- oder Host-Mounts', (t) => {
  const f = fixture(t, { EXIT_2: '1', OUT_2: 'Read-only file system' });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const creates = result.trace.split('\n').filter((line) => line.startsWith('docker create '));
  assert.equal(creates.length, 2);
  for (const line of creates) {
    for (const flag of ['--network none', '--user 65532:65532', '--read-only', '--tmpfs /tmp:', '--cap-drop ALL',
      '--security-opt no-new-privileges', '--memory 512m', '--memory-swap 512m', '--pids-limit 256', '--pull never',
      '--platform linux/arm64', '--label com.budricks.studio-image-check=']) {
      assert.ok(line.includes(flag), `${flag} fehlt in: ${line}`);
    }
    assert.doesNotMatch(line, /(^| )(-v|--volume|--mount|--volumes-from|--device|--privileged|--env-file|-e|--env|-p|--publish|--network host|--pid|--ipc host)( |=|$)/);
    assert.doesNotMatch(line, /docker\.sock|\/var\/run|colima/);
  }
  assert.match(creates[0], new RegExp(`--entrypoint node ${ref} --version$`));
  assert.match(creates[1], new RegExp(`--entrypoint touch ${ref} /etc/x$`));
  // Rückbau: jeder eigene Container wird entfernt, nie prune.
  // Rückbau mit -v: auch anonyme Volumes des Containers werden entfernt.
  assert.match(result.trace, /docker rm -f -v ctr-1\n/);
  assert.match(result.trace, /docker rm -f -v ctr-2\n/);
  assert.doesNotMatch(result.trace, /docker rm -f (?!-v )/);
  assert.doesNotMatch(result.trace, /prune/);
});

function assertNoContainer(result: { status: number | null; trace: string }, out: string) {
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.trace, /docker (create|start|run)/);
  assert.equal(existsSync(out), false);
}

test('Digest-Abweichung bricht vor dem Containerlauf ab', (t) => {
  const other = `sha256:${'c'.repeat(64)}`;
  for (const env of [
    { REPO_DIGESTS: `["factory30-candidate@${other}"]` },
    { REPO_DIGESTS: `["anderes-abbild@${digest}"]` },
    { REPO_DIGESTS: '[]' },
  ]) {
    const f = fixture(t, env);
    const result = f.run([ref, f.checksFile, f.out]);
    assertNoContainer(result, f.out);
    assert.match(result.stderr, /Digest/);
  }
  // Lokal gebautes Abbild ohne Registry-Digest: die Abbild-ID ist der Digest.
  const local = fixture(t, { REPO_DIGESTS: '[]', IMAGE_ID: digest, EXIT_2: '1', OUT_2: 'Read-only file system' });
  assert.equal(local.run([ref, local.checksFile, local.out]).status, 0);
});

test('Plattform-Abweichung bricht vor dem Containerlauf ab', (t) => {
  for (const env of [{ IMAGE_ARCH: 'amd64' }, { IMAGE_OS: 'windows' }]) {
    const f = fixture(t, env);
    const result = f.run([ref, f.checksFile, f.out]);
    assertNoContainer(result, f.out);
    assert.match(result.stderr, /Plattform/);
  }
});

test('ungültige Prüfdatei bricht vor jedem Docker-Aufruf ab', (t) => {
  const check = { name: 'ok', argv: ['true'] };
  const neg = negativeInContainer;
  const invalid: unknown[] = [
    'kein json',
    [],
    { version: 2, checks: [check, neg] },
    { version: 1, checks: [] },
    { version: 1, checks: [check], extra: 1 },
    { version: 1, checks: [{ argv: ['true'] }, neg] },
    { version: 1, checks: [{ name: '', argv: ['true'] }, neg] },
    { version: 1, checks: [{ name: 'a b', argv: ['true'] }, neg] },
    { version: 1, checks: [check, check, neg] },
    { version: 1, checks: [{ name: 'x' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: [] }, neg] },
    { version: 1, checks: [{ name: 'x', argv: 'sh -c true' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true', 1] }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['--privileged'] }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], exit_code: 256 }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], exit_code: '0' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], output_contains: '' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], timeout_seconds: 0 }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], timeout_seconds: 601 }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], unbekannt: true }, neg] },
    // Pflicht-Negativfall und eingebaute Fälle
    { version: 1, checks: [check] },
    { version: 1, checks: [check, { name: 'y', argv: ['true'], expect: 'pass' }] },
    { version: 1, checks: [check, { name: 'y', argv: ['true'], expect: 'vielleicht' }] },
    { version: 1, checks: [check, { name: 'y', argv: ['false'], expect: 'fail', exit_code: 0 }] },
    { version: 1, checks: [check, { name: 'y', builtin: 'unbekannt' }] },
    { version: 1, checks: [check, { name: 'y', builtin: 'wrong-digest', expect: 'pass' }] },
    { version: 1, checks: [check, { name: 'y', builtin: 'wrong-digest', argv: ['true'] }] },
    { version: 1, checks: [check, { name: 'y', builtin: 'wrong-digest', exit_code: 1 }] },
    // Negativfall im Container ist Pflicht und muss belegt scheitern (exit_code oder output_contains).
    { version: 1, checks: [check, wrongDigestOnly] },
    { version: 1, checks: [check, { name: 'y', argv: ['false'], expect: 'fail' }, wrongDigestOnly] },
  ];
  for (const content of invalid) {
    const f = fixture(t);
    f.writeChecks(content);
    const result = f.run([ref, f.checksFile, f.out]);
    assert.notEqual(result.status, 0, JSON.stringify(content));
    assert.match(result.stderr, /Prüfdatei/, JSON.stringify(content));
    assert.doesNotMatch(result.trace, /docker/, JSON.stringify(content));
    assert.equal(existsSync(f.out), false);
  }
});

test('Rückbau nach Abbruch entfernt nur eigene, gekennzeichnete Container und nie per prune', (t) => {
  for (const [env, status] of [
    [{ TERM_AT: 'ctr-2', SIGNAL: 'TERM' }, 143],
    [{ TERM_AT: 'ctr-2', SIGNAL: 'INT' }, 130],
  ] as const) {
    const f = fixture(t, { ...env, LEFTOVER: 'ctr-9' });
    const result = f.run([ref, f.checksFile, f.out]);
    assert.equal(result.status, status, JSON.stringify(env));
    const label = result.trace.match(/--label (com\.budricks\.studio-image-check=[0-9a-f]{16}) /)![1];
    // Erster Check regulär entfernt; nach dem Abbruch: gemerkter Container plus Label-Treffer dieses Laufs.
    assert.match(result.trace, new RegExp(`docker rm -f -v ctr-1\\n[\\s\\S]*docker ps -aq --filter label=${label}\\ndocker rm -f -v ctr-2\\ndocker rm -f -v ctr-9\\n$`));
    assert.doesNotMatch(result.trace, /prune|docker rm -f (?!-v ctr-)/);
    assert.equal(existsSync(f.out), false, 'kein halbes Ergebnis');
  }
});

test('scheitert docker create oder start, ist der Check rot und result.json wird trotzdem geschrieben', (t) => {
  for (const env of [{ FAIL_START: 'ctr-2' }, { FAIL_CREATE: 'ctr-2' }]) {
    const f = fixture(t, { ...env, EXIT_3: '1', OUT_3: 'Read-only file system' });
    f.writeChecks({ version: 1, checks: [
      { name: 'node-version', argv: ['node', '--version'], output_contains: 'v22' },
      { name: 'startet-nicht', argv: ['node', '--version'] },
      { name: 'kein-schreibzugriff', argv: ['touch', '/etc/x'], expect: 'fail', output_contains: 'Read-only' },
    ] });
    const result = f.run([ref, f.checksFile, f.out]);
    assert.equal(result.status, 1, JSON.stringify(env) + result.stderr);
    assert.match(result.stdout, /Ergebnis: rot/);
    const json = readChecks(f.out);
    assert.equal(json.result, 'fail');
    assert.deepEqual(json.checks.map((c) => [c.name, c.result, c.exit_code]),
      [['node-version', 'pass', 0], ['startet-nicht', 'fail', null], ['kein-schreibzugriff', 'pass', 1]], JSON.stringify(env));
    assert.match(json.checks[1].output, /Error response from daemon/);
    assert.ok(existsSync(join(f.out, 'result.json.sha256')));
    if (env.FAIL_START) assert.match(result.trace, /docker rm -f -v ctr-2\n/);
  }
});

test('nicht erfüllter Check macht das Ergebnis rot, result.json bleibt als Beleg', (t) => {
  const f = fixture(t, { EXIT_2: '0', OUT_1: 'v20.0.0' });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Ergebnis: rot/);
  const json = JSON.parse(readFileSync(join(f.out, 'result.json'), 'utf8'));
  assert.equal(json.result, 'fail');
  assert.deepEqual(json.checks.map((c: { result: string; exit_code: number }) => [c.result, c.exit_code]), [['fail', 0], ['fail', 0], ['pass', 1]]);
  assert.ok(existsSync(join(f.out, 'result.json.sha256')));
});

test('lange Ausgabe wird gekürzt; Zeitüberschreitung wird beendet und ist rot', (t) => {
  const f = fixture(t, { OUT_1: `v22${'x'.repeat(5000)}`, STATE_2: 'running' });
  f.writeChecks({ version: 1, checks: [
    { name: 'lang', argv: ['node', '--version'], output_contains: 'v22' },
    { name: 'haengt', argv: ['sleep', '9999'], timeout_seconds: 1 },
    negativeInContainer,
  ] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 1);
  assert.match(result.trace, /docker kill ctr-2\n/);
  const [lang, haengt] = JSON.parse(readFileSync(join(f.out, 'result.json'), 'utf8')).checks;
  assert.equal(lang.result, 'pass');
  assert.equal(lang.output.length, 4000);
  assert.equal(lang.output_truncated, true);
  assert.equal(haengt.result, 'fail');
  assert.equal(haengt.exit_code, null);
  assert.equal(haengt.timed_out, true);
});

test('argv bleibt Argumentliste: Leerzeichen und Zeilenumbrüche werden nicht zerlegt', (t) => {
  const f = fixture(t, { EXIT_2: '1' });
  f.writeChecks({ version: 1, checks: [{ name: 'argv', argv: ['sh', '-c', 'echo a b\necho c'] }, negativeInContainer] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.trace, new RegExp(`--entrypoint sh ${ref} -c echo a b\\necho c\\n`));
});

test('Ergebnisordner muss frisch sein; Prüfdatei und Skript müssen eingecheckt sein', (t) => {
  const exists = fixture(t);
  mkdirSync(exists.out);
  writeFileSync(join(exists.out, 'alt'), 'bleibt');
  const r1 = exists.run([ref, exists.checksFile, exists.out]);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /frisch/);
  assert.equal(readFileSync(join(exists.out, 'alt'), 'utf8'), 'bleibt');
  assert.doesNotMatch(r1.trace, /docker/);

  const dirty = fixture(t, { DIRTY: ' M checks/30.json\n' });
  const r2 = dirty.run([ref, dirty.checksFile, dirty.out]);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /Commit/);
  assert.doesNotMatch(r2.trace, /docker/);

  // Gitignorierte oder nicht verfolgte Prüfdatei: git status meldet sie nicht, ls-files --error-unmatch schon.
  const untracked = fixture(t, { UNTRACKED: '1' });
  const r5 = untracked.run([ref, untracked.checksFile, untracked.out]);
  assert.notEqual(r5.status, 0);
  assert.match(r5.stderr, /nicht von git verfolgt/);
  assert.match(r5.trace, /git -C \S+ ls-files --error-unmatch -- checks\/30\.json\n/);
  assert.doesNotMatch(r5.trace, /docker/);
  assert.equal(existsSync(untracked.out), false);

  // UID-Trennung: Betreiber und Prüf-UID dürfen nicht übereinstimmen.
  const same = fixture(t, { OPERATOR_UID: '65532' });
  const r4 = same.run([ref, same.checksFile, same.out]);
  assert.notEqual(r4.status, 0);
  assert.match(r4.stderr, /UID/);
  assert.doesNotMatch(r4.trace, /docker/);

  const outside = fixture(t);
  const foreign = join(outside.dir, 'fremd.json');
  writeFileSync(foreign, JSON.stringify(validChecks));
  const r3 = outside.run([ref, foreign, outside.out]);
  assert.notEqual(r3.status, 0);
  assert.match(r3.stderr, /nicht im Repo/);
  assert.doesNotMatch(r3.trace, /docker/);
});

test('Prüfdatei ohne Negativfall wird vor jedem Docker-Aufruf abgelehnt', (t) => {
  const f = fixture(t);
  f.writeChecks({ version: 1, checks: [{ name: 'nur-positiv', argv: ['true'] }, { name: 'auch-positiv', argv: ['false'], exit_code: 1 }] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Prüfdatei ungültig.*Negativfall/);
  assert.doesNotMatch(result.trace, /docker/);
  assert.equal(existsSync(f.out), false);
});

type CheckResult = { name: string; expect: string; result: string; exit_code: number | null; output: string; output_truncated: boolean; builtin?: string };
const readChecks = (out: string): { result: string; checks: CheckResult[] } => JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));

test('Negativfall: erwartetes Scheitern ist grün, Nicht-Scheitern macht Check und Gesamtergebnis rot', (t) => {
  const checks = { version: 1, checks: [
    { name: 'muss-scheitern', argv: ['wget', 'http://example.org'], expect: 'fail', output_contains: 'bad address' },
    { name: 'scheitert-anders', argv: ['touch', '/etc/x'], expect: 'fail', exit_code: 2 },
    { name: 'scheitert-ohne-grund', argv: ['touch', '/etc/x'], expect: 'fail', output_contains: 'Read-only' },
    { name: 'haengt', argv: ['sleep', '9999'], expect: 'fail', exit_code: 1, timeout_seconds: 1 },
    wrongDigestOnly,
  ] };
  const green = fixture(t, { EXIT_1: '1', OUT_1: 'wget: bad address', EXIT_2: '2', EXIT_3: '1', OUT_3: 'Read-only file system', EXIT_4: '1' });
  green.writeChecks(checks);
  const ok = green.run([ref, green.checksFile, green.out]);
  assert.equal(ok.status, 0, ok.stderr);
  const okJson = readChecks(green.out);
  assert.equal(okJson.result, 'pass');
  assert.deepEqual(okJson.checks.map((c) => [c.name, c.expect, c.result]), [
    ['muss-scheitern', 'fail', 'pass'], ['scheitert-anders', 'fail', 'pass'], ['scheitert-ohne-grund', 'fail', 'pass'],
    ['haengt', 'fail', 'pass'], ['falscher-digest', 'fail', 'pass'],
  ]);

  // Exit 0, falscher Exitcode, fehlender Grund, Zeitüberschreitung: jeweils kein belegtes Scheitern.
  const red = fixture(t, { EXIT_1: '0', OUT_1: 'heruntergeladen', EXIT_2: '1', EXIT_3: '1', OUT_3: 'Permission denied', STATE_4: 'running' });
  red.writeChecks(checks);
  const bad = red.run([ref, red.checksFile, red.out]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /Ergebnis: rot/);
  const badJson = readChecks(red.out);
  assert.equal(badJson.result, 'fail');
  assert.deepEqual(badJson.checks.map((c) => [c.name, c.result, c.exit_code]), [
    ['muss-scheitern', 'fail', 0], ['scheitert-anders', 'fail', 1], ['scheitert-ohne-grund', 'fail', 1],
    ['haengt', 'fail', null], ['falscher-digest', 'pass', 1],
  ]);
});

test('eingebauter Negativfall „falscher Digest“ läuft im Skript selbst und erscheint im result.json', (t) => {
  const f = fixture(t, { EXIT_1: '1' });
  f.writeChecks({ version: 1, checks: [negativeInContainer, wrongDigestOnly] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const inspects = [...result.trace.matchAll(/^docker image inspect --format \{\{json \.\}\} (.*)$/gm)].map((m) => m[1]);
  assert.equal(inspects.length, 2);
  assert.equal(inspects[0], ref);
  assert.match(inspects[1], /^factory30-candidate@sha256:[0-9a-f]{64}$/);
  assert.notEqual(inspects[1], ref);
  // Nur der Negativfall im Container startet einen Container, der eingebaute Fall nicht.
  assert.equal([...result.trace.matchAll(/^docker create /gm)].length, 1);
  const json = readChecks(f.out);
  assert.equal(json.result, 'pass');
  assert.equal(json.checks.length, 2);
  const [, c] = json.checks;
  assert.deepEqual([c.name, c.builtin, c.expect, c.result, c.exit_code], ['falscher-digest', 'wrong-digest', 'fail', 'pass', 1]);
  assert.match(c.output, /No such image/);

  // Nimmt das Tor den falschen Digest an, ist der Fall rot – und die Inspect-Daten landen nicht im Ergebnis.
  const accepted = fixture(t, { WRONG_DIGEST_FOUND: '1', EXIT_1: '1' });
  accepted.writeChecks({ version: 1, checks: [negativeInContainer, wrongDigestOnly] });
  const r2 = accepted.run([ref, accepted.checksFile, accepted.out]);
  assert.equal(r2.status, 1);
  const raw = readFileSync(join(accepted.out, 'result.json'), 'utf8');
  const j2 = JSON.parse(raw);
  assert.equal(j2.result, 'fail');
  assert.deepEqual([j2.checks[1].result, j2.checks[1].exit_code], ['fail', 0]);
  assert.doesNotMatch(raw, /GEHEIM|RepoDigests/);
});

test('Check-Ausgaben werden redigiert und danach auf feste Länge gekürzt', (t) => {
  const secrets = [
    'API_KEY=abc123geheim', 'GITHUB_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ012345', 'DB_PASSWORD=hunter2',
    'password: hunter3', 'HOME=/home/pruef', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
    'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
    'AKIAIOSFODNN7EXAMPLE', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY-----',
    // JSON-/YAML-artig und Schlüsselwort mit Leerraum
    '{"api_key": "jsonwert1", "password":"jsonwert2"}', 'token: yamlwert3', 'TOKEN leerwert4',
  ];
  const f = fixture(t, { OUT_1: `v22\n${secrets.join('\n')}\nok`, OUT_2: `${'TOKEN=x '.repeat(10)}${'y'.repeat(5000)}`, EXIT_2: '1' });
  f.writeChecks({ version: 1, checks: [
    { name: 'env', argv: ['env'], output_contains: 'v22' },
    { name: 'lang', argv: ['cat', '/x'], expect: 'fail', exit_code: 1 },
  ] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const raw = readFileSync(join(f.out, 'result.json'), 'utf8');
  for (const leak of ['abc123geheim', 'ghp_0123', 'hunter2', 'hunter3', '/home/pruef', 'eyJhbGci', 'sk-ant-api03', 'github_pat_11',
    'AKIAIOSFODNN7EXAMPLE', 'b3BlbnNzaC1rZXktdjEAAAA', 'jsonwert1', 'jsonwert2', 'yamlwert3', 'leerwert4']) {
    assert.ok(!raw.includes(leak), `${leak} nicht redigiert`);
  }
  const [env, lang] = readChecks(f.out).checks;
  assert.match(env.output, /^v22\n/);
  assert.match(env.output, /API_KEY=\[REDIGIERT\]/);
  assert.match(env.output, /"api_key": \[REDIGIERT\], "password":\[REDIGIERT\]/);
  assert.match(env.output, /\nTOKEN \[REDIGIERT\]\n/);
  assert.match(env.output, /\nok$/);
  assert.equal(env.output_truncated, false);
  assert.equal(lang.output.length, 4000);
  assert.equal(lang.output_truncated, true);
  assert.match(lang.output, /^(TOKEN=\[REDIGIERT\] ){10}y/);
});

// root-Profil (#68): nur mit Schalter --root-profile und nur für Checks mit "profile": "root".
const rootChecks = { version: 1, checks: [
  { name: 'als-nicht-root', argv: ['id', '-u'], output_contains: '65532' },
  { name: 'als-root', argv: ['id', '-u'], profile: 'root', output_contains: '0' },
  { name: 'kein-schreibzugriff', argv: ['touch', '/etc/x'], expect: 'fail', exit_code: 1 },
  wrongDigestOnly,
] };
const keyPlaceholder = 'OPENAI_API_KEY=PLATZHALTER-studio-image-check-kein-schluessel';
const createLines = (trace: string) => trace.split('\n').filter((line) => line.startsWith('docker create '));

test('root-Check ohne Schalter bricht vor jedem Docker-Aufruf ab', (t) => {
  const f = fixture(t);
  f.writeChecks(rootChecks);
  const result = f.run([ref, f.checksFile, f.out]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /root-Profil.*--root-profile/);
  assert.match(result.stderr, /als-root/);
  assert.doesNotMatch(result.trace, /docker/);
  assert.equal(existsSync(f.out), false);
});

test('profile ist nur "root" oder "nonroot" und nur bei Befehls-Checks erlaubt', (t) => {
  for (const content of [
    { version: 1, checks: [{ name: 'x', argv: ['true'], profile: 'admin' }, negativeInContainer] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], profile: true }, negativeInContainer] },
    { version: 1, checks: [negativeInContainer, { ...wrongDigestOnly, profile: 'root' }] },
  ]) {
    const f = fixture(t);
    f.writeChecks(content);
    const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
    assert.notEqual(result.status, 0, JSON.stringify(content));
    assert.match(result.stderr, /Prüfdatei ungültig.*profile/, JSON.stringify(content));
    assert.doesNotMatch(result.trace, /docker/);
  }
});

test('ein Tag ohne Digest wird auch mit Schalter abgelehnt', (t) => {
  const f = fixture(t);
  f.writeChecks(rootChecks);
  const result = f.run(['--root-profile', 'factory30-candidate:latest', f.checksFile, f.out]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Digest/);
  assert.doesNotMatch(result.trace, /docker/);
});

test('mit Schalter läuft nur der markierte Check als root: cap-drop ALL und genau SETUID, SETGID, KILL', (t) => {
  const f = fixture(t, { OUT_1: '65532', OUT_2: '0', EXIT_3: '1' });
  f.writeChecks(rootChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const [nonroot, root, negative] = createLines(result.trace);
  for (const line of [nonroot, negative]) {
    assert.ok(line.includes('--user 65532:65532'), line);
    assert.doesNotMatch(line, /--cap-add|--user 0:0|PLATZHALTER/);
  }
  assert.ok(root.includes('--user 0:0'), root);
  assert.doesNotMatch(root, /65532/);
  assert.match(root, / --cap-drop ALL /);
  const caps = [...root.matchAll(/--cap-add[ =](\S+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(caps, ['KILL', 'SETGID', 'SETUID'], 'genau drei Capabilities, keine vierte');
  assert.doesNotMatch(root, /--cap-add=|--privileged|CAP_|ALL --cap-add ALL/);
  const json = readChecks(f.out);
  assert.deepEqual(json.checks.map((c) => [c.name, (c as CheckResult & { profile: string }).profile]),
    [['als-nicht-root', 'nonroot'], ['als-root', 'root'], ['kein-schreibzugriff', 'nonroot'], ['falscher-digest', 'none']]);
  assert.equal((json as unknown as { root_profile: boolean }).root_profile, true);
});

test('root-Containerlauf bleibt voll abgeschottet, ohne Socket- oder Host-Mount', (t) => {
  const f = fixture(t, { OUT_1: '65532', OUT_2: '0', EXIT_3: '1' });
  f.writeChecks(rootChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const root = createLines(result.trace)[1];
  for (const flag of ['--network none', '--read-only', '--tmpfs /tmp:', '--cap-drop ALL', '--security-opt no-new-privileges',
    '--memory 512m', '--memory-swap 512m', '--pids-limit 256', '--cpus 1', '--pull never', '--platform linux/arm64',
    '--label com.budricks.studio-image-check=']) {
    assert.ok(root.includes(flag), `${flag} fehlt in: ${root}`);
  }
  assert.doesNotMatch(root, /(^| )(-v|--volume|--mount|--volumes-from|--device|--privileged|--env-file|-p|--publish|--network host|--pid|--ipc host|--userns|--cgroupns)( |=|$)/);
  assert.doesNotMatch(root, /docker\.sock|\/var\/run|colima|seccomp=unconfined|apparmor=unconfined/);
  assert.match(root, new RegExp(`--entrypoint id ${ref} -u$`));
});

test('Schlüssel-Platzhalter: benannt, erkennbar, kein Schlüsselwert aus der Umgebung des Betreibers', (t) => {
  const secret = 'sk-proj-ECHTERSCHLUESSEL0123456789';
  const f = fixture(t, { OUT_1: '65532', OUT_2: '0', EXIT_3: '1', OPENAI_API_KEY: secret, ANTHROPIC_API_KEY: secret, GH_TOKEN: secret });
  f.writeChecks(rootChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const [nonroot, root] = createLines(result.trace);
  // Genau eine Umgebungsvariable, mit festem Wert (nie "-e NAME" ohne Wert, das den Wert des Betreibers übernähme).
  assert.deepEqual([...root.matchAll(/(?:^| )(?:-e|--env)[ =](\S+)/g)].map((m) => m[1]), [keyPlaceholder]);
  assert.doesNotMatch(nonroot, /(^| )(-e|--env)( |=)/);
  assert.ok(!result.trace.includes(secret), 'Schlüsselwert des Betreibers erreicht docker nicht');
  assert.ok(!readFileSync(join(f.out, 'result.json'), 'utf8').includes(secret));
});

test('Rückbau nach Abbruch entfernt auch Container des root-Profils, nur eigene und nie per prune', (t) => {
  const f = fixture(t, { OUT_1: '65532', TERM_AT: 'ctr-2', SIGNAL: 'TERM', LEFTOVER: 'ctr-9' });
  f.writeChecks(rootChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 143);
  assert.ok(createLines(result.trace)[1].includes('--user 0:0'));
  const label = result.trace.match(/--label (com\.budricks\.studio-image-check=[0-9a-f]{16}) /)![1];
  assert.match(result.trace, new RegExp(`docker ps -aq --filter label=${label}\\ndocker rm -f -v ctr-2\\ndocker rm -f -v ctr-9\\n$`));
  assert.doesNotMatch(result.trace, /prune|docker rm -f (?!-v ctr-)/);
  assert.equal(existsSync(f.out), false);
});

test('Schalter ohne root-Check ändert nichts: alle Läufe als 65532:65532', (t) => {
  const f = fixture(t, { EXIT_2: '1', OUT_2: 'Read-only file system' });
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  for (const line of createLines(result.trace)) {
    assert.ok(line.includes('--user 65532:65532'));
    assert.doesNotMatch(line, /--cap-add|--env/);
  }
});

// Nachweis 1 für #30 (#69): Rechtewechsel root → pwuser im root-Profil, geprüft an der echten Prüfdatei checks/30.json.
type Check30 = { name: string; argv?: string[]; builtin?: string; expect?: string; exit_code?: number; output_contains?: string; profile?: string };
const checks30Raw = readFileSync(new URL('../checks/30.json', import.meta.url), 'utf8');
const checks30: { version: number; checks: Check30[] } = JSON.parse(checks30Raw);
const positiveName = 'rechtewechsel-werkzeug-als-pwuser';
const counterName = 'gegenprobe-pwuser-schreibt-nicht-in-root-pfad';
const measurement = 'Werkzeug-Messung (pwuser 1001:1001): Uid 1001 1001 1001 1001, Gid 1001 1001 1001 1001, CapEff 0000000000000000, NoNewPrivs 1';
const denied = "touch: cannot touch '/tmp/sf69-root-eigen/pwuser-probe': Permission denied";
const check30 = (name: string) => checks30.checks.find((c) => c.name === name)!;
// Containernummer im simulierten docker (EXIT_<n>/OUT_<n>): Position unter den Befehls-Checks.
const containerNo = (name: string) => checks30.checks.filter((c) => c.argv).findIndex((c) => c.name === name) + 1;
// Simulierte Ausgaben, bei denen jeder Check von checks/30.json grün ist.
function green30(): Env {
  const env: Env = {};
  for (const c of checks30.checks.filter((x) => x.argv)) {
    const n = containerNo(c.name);
    env[`EXIT_${n}`] = String(c.exit_code ?? (c.expect === 'fail' ? 1 : 0));
    env[`OUT_${n}`] = c.output_contains ?? '';
  }
  return env;
}
const run30 = (t: Parameters<typeof fixture>[0], env: Env, args: string[] = ['--root-profile']) => {
  const f = fixture(t, env);
  f.writeChecks(checks30Raw);
  const result = f.run([...args, ref, f.checksFile, f.out]);
  return { f, result };
};
// Die Prüfskripte der root-Checks: Node-Zeilen, die argv per printf an node übergibt (nach dem Namen "sf69").
const harness = (c: Check30) => c.argv!.slice(c.argv!.indexOf('sf69') + 1).join('\n');

test('checks/30.json: Positiv-Check und Gegenprobe im root-Profil, bestehende Nicht-root-Checks bleiben', () => {
  const positive = check30(positiveName), counter = check30(counterName);
  assert.equal(positive.profile, 'root');
  assert.equal(positive.expect ?? 'pass', 'pass');
  assert.equal(positive.output_contains, measurement);
  assert.equal(counter.profile, 'root');
  assert.equal(counter.expect, 'fail');
  assert.equal(counter.exit_code, 1);
  assert.equal(counter.output_contains, denied);
  for (const name of ['openai-verweigert-start-ohne-root', 'image-dateisystem-schreibgeschuetzt', 'falscher-digest']) {
    assert.ok(check30(name), name);
    assert.equal(check30(name).profile ?? 'nonroot', 'nonroot', name);
  }
  assert.deepEqual(checks30.checks.filter((c) => c.profile === 'root').map((c) => c.name).sort(), [counterName, positiveName].sort());
});

test('checks/30.json: root-Checks laufen über den echten Entrypoint des OpenAI-Betriebs, nur mit dem Schlüssel-Platzhalter', () => {
  for (const name of [positiveName, counterName]) {
    const js = harness(check30(name));
    assert.match(js, /spawn\('bash', \['\/factory\/entrypoint\.sh'\]/, name);
    assert.match(js, /PROVIDER: 'openai'/, name);
    assert.match(js, /functionCall\('run_command'/, name);
    // Der Schlüssel kommt nur aus der Containerumgebung und muss der Platzhalter des Skripts sein; sonst Abbruch.
    assert.ok(js.includes(`'${keyPlaceholder.split('=')[1]}'`), name);
    assert.match(js, /OPENAI_API_KEY: process\.env\.OPENAI_API_KEY/, name);
    assert.match(js, /process\.getuid\(\) !== 0/, name);
    assert.match(js, /authorization !== `Bearer \$\{PLATZHALTER\}`/, name);
  }
  // Gemessen wird am Werkzeugprozess selbst, nicht aus der Konfiguration abgeleitet.
  assert.match(harness(check30(positiveName)), /cat \/proc\/self\/status/);
});

test('checks/30.json: Prüfskripte der root-Checks sind gültiges JavaScript', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checks30-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [positiveName, counterName]) {
    const file = join(dir, `${name}.mjs`);
    writeFileSync(file, harness(check30(name)));
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});

test('checks/30.json: keine Host-Pfade und keine Schlüssel', () => {
  for (const pattern of [/\bsk-[A-Za-z0-9_-]{16,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /github_pat_/, /xox[abprs]-[A-Za-z0-9-]{10,}/,
    /\b(AKIA|ASIA)[0-9A-Z]{16}\b/, /PRIVATE KEY/, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./, /Bearer [A-Za-z0-9._~+/=-]{20,}/]) {
    assert.doesNotMatch(checks30Raw, pattern);
  }
  for (const hostPath of ['/Users/', '/etc/software-factory', 'docker.sock', '/var/run', 'colima', '/srv/', '/opt/software-factory', '/root/']) {
    assert.ok(!checks30Raw.includes(hostPath), hostPath);
  }
  // Als Schlüsselwert stehen nur der Platzhalter des Skripts und der synthetische Testwert in der Datei.
  const keyValues = [...checks30Raw.matchAll(/OPENAI_API_KEY(?:=|: ')([^'\s"\\]+)/g)].map((m) => m[1]);
  assert.ok(keyValues.length > 0);
  for (const value of keyValues) assert.ok(['synthetic-only-not-a-credential', keyPlaceholder.split('=')[1]].includes(value), value);
});

test('checks/30.json: ohne Schalter bricht der Lauf vor jedem Docker-Aufruf ab und nennt beide root-Checks', (t) => {
  const { f, result } = run30(t, green30(), []);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`root-Profil für: .*${positiveName}`));
  assert.match(result.stderr, new RegExp(counterName));
  assert.doesNotMatch(result.trace, /docker/);
  assert.equal(existsSync(f.out), false);
});

test('checks/30.json: mit Schalter und richtiger Messung grün; nur die beiden root-Checks laufen als root', (t) => {
  const { f, result } = run30(t, green30());
  assert.equal(result.status, 0, result.stderr);
  const json = readChecks(f.out);
  assert.equal(json.result, 'pass');
  const creates = createLines(result.trace);
  for (const c of checks30.checks.filter((x) => x.argv)) {
    const line = creates[containerNo(c.name) - 1];
    if (c.profile === 'root') {
      assert.ok(line.includes(`--user 0:0 --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL --env ${keyPlaceholder} `), line);
    } else {
      assert.ok(line.includes('--user 65532:65532'), c.name);
      assert.doesNotMatch(line, /--cap-add|PLATZHALTER/);
    }
  }
  assert.deepEqual(json.checks.filter((c) => (c as CheckResult & { profile: string }).profile === 'root').map((c) => [c.name, c.result]),
    [[positiveName, 'pass'], [counterName, 'pass']]);
});

test('checks/30.json: falsche Messung macht den Positiv-Check und das Gesamtergebnis rot', (t) => {
  const n = containerNo(positiveName);
  const wrong: Array<[string, Env]> = [
    ['UID 0', { [`OUT_${n}`]: measurement.replace('Uid 1001 1001 1001 1001', 'Uid 0 0 0 0') }],
    ['nur effektive UID gewechselt', { [`OUT_${n}`]: measurement.replace('Uid 1001 1001 1001 1001', 'Uid 0 1001 0 1001') }],
    ['GID 0', { [`OUT_${n}`]: measurement.replace('Gid 1001 1001 1001 1001', 'Gid 0 0 0 0') }],
    ['CapEff ≠ 0', { [`OUT_${n}`]: measurement.replace('CapEff 0000000000000000', 'CapEff 00000000000000c0') }],
    ['NoNewPrivs 0', { [`OUT_${n}`]: measurement.replace('NoNewPrivs 1', 'NoNewPrivs 0') }],
    ['Messung bricht ab', { [`EXIT_${n}`]: '70', [`OUT_${n}`]: 'Abbruch der Messung: Check läuft nicht als root' }],
    ['richtige Zeile, aber Exitcode ≠ 0', { [`EXIT_${n}`]: '1' }],
  ];
  for (const [label, env] of wrong) {
    const { f, result } = run30(t, { ...green30(), ...env });
    assert.equal(result.status, 1, label);
    const json = readChecks(f.out);
    assert.equal(json.result, 'fail', label);
    assert.deepEqual(json.checks.filter((c) => c.result === 'fail').map((c) => c.name), [positiveName], label);
  }
});

test('checks/30.json: gelingt die Gegenprobe oder scheitert sie aus anderem Grund, ist sie rot', (t) => {
  const n = containerNo(counterName);
  const wrong: Array<[string, Env]> = [
    ['Schreiben gelingt', { [`EXIT_${n}`]: '0', [`OUT_${n}`]: 'exit_code: 0' }],
    ['nur schreibgeschütztes Dateisystem', { [`EXIT_${n}`]: '1', [`OUT_${n}`]: "touch: cannot touch '/tmp/sf69-root-eigen/pwuser-probe': Read-only file system" }],
    ['Messaufbau scheitert', { [`EXIT_${n}`]: '70', [`OUT_${n}`]: `Abbruch der Messung: root kann nicht schreiben. ${denied}` }],
  ];
  for (const [label, env] of wrong) {
    const { f, result } = run30(t, { ...green30(), ...env });
    assert.equal(result.status, 1, label);
    const json = readChecks(f.out);
    assert.deepEqual(json.checks.filter((c) => c.result === 'fail').map((c) => c.name), [counterName], label);
  }
});
