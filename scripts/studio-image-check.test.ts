import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    printf '%s\\0' "$@" > "$TRACE.create-$n"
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
      // Argumente des n-ten docker create, unverändert (NUL-getrennt protokolliert).
      const createArgs = (n: number) => readFileSync(`${trace}.create-${n}`, 'utf8').split('\0').slice(0, -1);
      return { ...result, trace: readFileSync(trace, 'utf8'), createArgs };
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
    { name: 'node-version', expect: 'pass', profile: 'nonroot', user: '65532:65532', exit_code: 0, result: 'pass', output: 'v22.1.0', output_truncated: false },
    { name: 'kein-schreibzugriff', expect: 'fail', profile: 'nonroot', user: '65532:65532', exit_code: 1, result: 'pass', output: 'touch: /etc/x: Read-only file system', output_truncated: false },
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

test('Check als pwuser läuft mit denselben Abschottungs-Flags, nur mit anderem --user; result.json nennt den Nutzer', (t) => {
  const f = fixture(t, { EXIT_3: '1', OUT_3: 'Read-only file system' });
  f.writeChecks({ version: 1, checks: [
    { name: 'standard', argv: ['node', '--version'] },
    { name: 'als-pwuser', argv: ['node', '--version'], user: 'pwuser' },
    { name: 'standard-ausdruecklich', argv: ['touch', '/etc/x'], expect: 'fail', exit_code: 1, user: '65532:65532' },
  ] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const creates = result.trace.split('\n').filter((line) => line.startsWith('docker create '));
  assert.equal(creates.length, 3);
  // Bis auf Name/Lauf-ID und --user sind die Aufrufe gleich.
  const normalize = (line: string) => line.replace(/sf-image-check-[0-9a-f]{16}-\d+/, 'NAME').replace(/=[0-9a-f]{16} /, '=ID ');
  assert.equal(normalize(creates[1]), normalize(creates[0]).replace('--user 65532:65532', '--user pwuser'));
  assert.ok(creates[1].includes(' --network none --user pwuser --cap-drop ALL --read-only '), creates[1]);
  assert.ok(creates[2].includes(' --user 65532:65532 '), creates[2]);
  assert.equal([...result.trace.matchAll(/--user /g)].length, 3);
  const json = readChecks(f.out);
  assert.deepEqual(json.checks.map((c) => [c.name, c.user, c.result]),
    [['standard', '65532:65532', 'pass'], ['als-pwuser', 'pwuser', 'pass'], ['standard-ausdruecklich', '65532:65532', 'pass']]);
});

test('Betreiber-UID-Trennung bleibt auch mit pwuser-Checks bestehen', (t) => {
  const f = fixture(t, { OPERATOR_UID: '65532' });
  f.writeChecks({ version: 1, checks: [{ name: 'als-pwuser', argv: ['true'], user: 'pwuser' }, negativeInContainer] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /UID/);
  assert.doesNotMatch(result.trace, /docker/);
});

test('mit pwuser-Check wird eine Betreiber-UID gleich der pwuser-UID 1001 vor jedem Containerlauf abgelehnt', (t) => {
  const f = fixture(t, { OPERATOR_UID: '1001' });
  f.writeChecks({ version: 1, checks: [{ name: 'als-pwuser', argv: ['true'], user: 'pwuser' }, negativeInContainer] });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Betreiber-UID gleicht der pwuser-UID 1001/);
  assert.doesNotMatch(result.trace, /docker/);
  assert.equal(existsSync(f.out), false);
});

test('ohne pwuser-Check bleibt die Betreiber-UID 1001 erlaubt', (t) => {
  const f = fixture(t, { OPERATOR_UID: '1001', EXIT_2: '1', OUT_2: 'touch: /etc/x: Read-only file system' });
  const result = f.run([ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.trace, /docker create /);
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
    // Nutzerwahl: nur der Standard 65532:65532 und pwuser.
    { version: 1, checks: [{ name: 'x', argv: ['true'], user: 'root' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], user: '0:0' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], user: '1001' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], user: 'pwuser:root' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], user: '' }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], user: 65532 }, neg] },
    { version: 1, checks: [{ name: 'x', argv: ['true'], user: ['pwuser'] }, neg] },
    { version: 1, checks: [check, { name: 'y', builtin: 'wrong-digest', user: 'pwuser' }, neg] },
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

type CheckResult = { name: string; expect: string; user?: string; result: string; exit_code: number | null; output: string; output_truncated: boolean; builtin?: string };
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

test('user (#62) gibt es nur im Nicht-root-Profil: zusammen mit profile root abgelehnt, root-Checks ohne user im Beleg', (t) => {
  for (const user of ['pwuser', '65532:65532']) {
    const f = fixture(t);
    const content = { version: 1, checks: [{ name: 'x', argv: ['true'], profile: 'root', user }, negativeInContainer] };
    f.writeChecks(content);
    const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
    assert.notEqual(result.status, 0, user);
    assert.match(result.stderr, /Prüfdatei ungültig.*user gibt es nur im Nicht-root-Profil/, user);
    assert.doesNotMatch(result.trace, /docker/);
  }
  const f = fixture(t, { OUT_1: '65532', OUT_2: '0', EXIT_3: '1' });
  f.writeChecks(rootChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const json = readChecks(f.out);
  for (const c of json.checks) {
    if (c.profile === 'root') assert.ok(!('user' in c), c.name);
    if (c.profile === 'nonroot') assert.equal(c.user, '65532:65532', c.name);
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

// Testreihe (#70): alle Testdateien eines Ordners im Abbild, Zählung aus der node-test-Zusammenfassung (TAP).
type Counts = { tests: number; suites?: number; pass: number; fail: number; cancelled: number; skipped: number; todo: number };
const tapSummary = (c: Counts) => ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']
  .map((k) => `# ${k} ${(c as Record<string, number>)[k] ?? 0}`).join('\n') + '\n# duration_ms 1234.5\n';
const tapGreen = `TAP version 13\n# Subtest: a\nok 1 - a\n  ---\n  duration_ms: 1\n  ...\n${tapSummary({ tests: 12, suites: 2, pass: 12, fail: 0, cancelled: 0, skipped: 0, todo: 0 })}`;
const suiteChecks = { version: 1, checks: [
  { name: 'suite-worker', test_suite: '/factory/openai-worker', test_files: ['access.test.ts', 'main.test.ts'], profile: 'root', timeout_seconds: 600 },
  negativeInContainer,
] };
type SuiteResult = CheckResult & { profile: string; timed_out?: boolean;
  test_suite: { name: string; tests: number | null; pass: number | null; fail: number | null; skipped: number | null; cancelled: number | null; todo: number | null; exit_code: number | null } };
const readSuite = (out: string) => (readChecks(out) as unknown as { result: string; checks: SuiteResult[] });

test('Testreihe: vollständige grüne Ausgabe ergibt pass, Zählung und Exitcode stehen je Suite im result.json', (t) => {
  const f = fixture(t, { OUT_1: tapGreen, EXIT_2: '1' });
  f.writeChecks(suiteChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const json = readSuite(f.out);
  assert.equal(json.result, 'pass');
  const [suite] = json.checks;
  assert.equal(suite.name, 'suite-worker');
  assert.equal(suite.result, 'pass');
  assert.equal(suite.profile, 'root');
  assert.deepEqual(suite.test_suite, { name: '/factory/openai-worker', tests: 12, pass: 12, fail: 0, skipped: 0, cancelled: 0, todo: 0, exit_code: 0 });
  // Im root-Profil, Auswahl aller Testdateien im Ordner des Abbilds, TAP-Reporter, erwartete Dateien als Argumente.
  const create = result.trace.match(/^docker create [\s\S]*?(?=\ndocker start )/m)![0];
  assert.ok(create.includes('--user 0:0'), create);
  assert.match(create, /--entrypoint \/usr\/bin\/env /);
  assert.match(create, /find \. -type f/);
  assert.match(create, /--test-reporter=tap/);
  assert.match(create, / testreihe \/factory\/openai-worker access\.test\.ts main\.test\.ts$/);
  // Nur Testreihen: tmpfs unter /tmp ohne noexec (Tests legen ausführbare Fälschungen an), nosuid/nodev und Größe bleiben.
  assert.ok(create.includes('--tmpfs /tmp:rw,exec,nosuid,nodev,size=64m'), create);
  assert.doesNotMatch(create, /noexec/);
  // Befehls-Checks behalten noexec.
  const other = createLines(result.trace)[1];
  assert.ok(other.includes('--tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m'), other);
});

test('Testreihe: Übersprungene, abgebrochene, offene, fehlgeschlagene Tests, Exit ≠ 0, 0 Tests, fehlende Zusammenfassung oder Zeitüberschreitung sind rot', (t) => {
  const counts = (c: Partial<Counts>) => tapSummary({ tests: 5, pass: 5, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...c });
  const cases: [string, Env, Partial<SuiteResult['test_suite']>][] = [
    ['übersprungen', { OUT_1: counts({ pass: 4, skipped: 1 }) }, { tests: 5, skipped: 1, exit_code: 0 }],
    ['abgebrochen', { OUT_1: counts({ pass: 4, cancelled: 1 }), EXIT_1: '1' }, { cancelled: 1, exit_code: 1 }],
    ['offen', { OUT_1: counts({ pass: 4, todo: 1 }) }, { todo: 1, exit_code: 0 }],
    ['fehlgeschlagen', { OUT_1: counts({ pass: 4, fail: 1 }), EXIT_1: '1' }, { fail: 1, exit_code: 1 }],
    ['exit-ungleich-0', { OUT_1: counts({}), EXIT_1: '7' }, { tests: 5, exit_code: 7 }],
    ['keine-tests', { OUT_1: counts({ tests: 0, pass: 0 }) }, { tests: 0, exit_code: 0 }],
    ['ohne-zusammenfassung', { OUT_1: 'TAP version 13\nok 1 - a\n' }, { tests: null, pass: null, skipped: null, exit_code: 0 }],
    ['unvollstaendige-zusammenfassung', { OUT_1: '# tests 5\n# pass 5\n# fail 0\n' }, { tests: null, exit_code: 0 }],
    ['erwartete-datei-fehlt', { OUT_1: 'Testreihe: erwartete Testdatei fehlt: /factory/openai-worker/main.test.ts', EXIT_1: '3' }, { tests: null, exit_code: 3 }],
    ['zeitueberschreitung', { OUT_1: 'TAP version 13\nok 1 - a\n', STATE_1: 'running' }, { tests: null, exit_code: null }],
  ];
  for (const [label, env, expected] of cases) {
    const f = fixture(t, { ...env, EXIT_2: '1' });
    f.writeChecks({ ...suiteChecks, checks: [{ ...suiteChecks.checks[0], timeout_seconds: 1 }, negativeInContainer] });
    const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
    assert.equal(result.status, 1, label + result.stderr);
    assert.match(result.stdout, /Ergebnis: rot/, label);
    const json = readSuite(f.out);
    assert.equal(json.result, 'fail', label);
    const [suite, negative] = json.checks;
    assert.equal(suite.result, 'fail', label);
    assert.equal(negative.result, 'pass', label);
    assert.equal(suite.test_suite.name, '/factory/openai-worker', label);
    for (const [k, v] of Object.entries(expected)) assert.equal(suite.test_suite[k as keyof SuiteResult['test_suite']], v, `${label}: ${k}`);
    if (label === 'zeitueberschreitung') {
      assert.equal(suite.timed_out, true);
      assert.match(result.trace, /docker kill ctr-1\n/);
    }
  }
});

test('Testreihe: Zählung kommt auch bei gekürzter Ausgabe korrekt an (Auswertung vor dem Kürzen)', (t) => {
  const noise = Array.from({ length: 400 }, (_, i) => `# Subtest: fall ${i}\nok ${i + 1} - fall ${i}`).join('\n');
  const output = `TAP version 13\n${noise}\n${tapSummary({ tests: 400, pass: 400, fail: 0, cancelled: 0, skipped: 0, todo: 0 })}`;
  assert.ok(output.length > 8000);
  const f = fixture(t, { OUT_1: output, EXIT_2: '1' });
  f.writeChecks(suiteChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const [suite] = readSuite(f.out).checks;
  assert.equal(suite.output_truncated, true);
  assert.equal(suite.output.length, 4000);
  assert.doesNotMatch(suite.output, /# tests 400/, 'Zusammenfassung liegt hinter der Kürzung');
  assert.deepEqual(suite.test_suite, { name: '/factory/openai-worker', tests: 400, pass: 400, fail: 0, skipped: 0, cancelled: 0, todo: 0, exit_code: 0 });
  assert.equal(suite.result, 'pass');
});

test('Testreihe im Container: wählt alle Testdateien aus dem Ordner, fehlende erwartete Datei oder leerer Ordner ist rot', (t) => {
  const f = fixture(t, { OUT_1: tapGreen, EXIT_2: '1' });
  f.writeChecks(suiteChecks);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.equal(result.status, 0, result.stderr);
  const args = result.createArgs(1);
  // Leere Umgebung im Container, danach bash -c <Auswahl> testreihe <Ordner> <erwartete Dateien>.
  const entry = args.indexOf('--entrypoint');
  assert.deepEqual(args.slice(entry, entry + 3), ['--entrypoint', '/usr/bin/env', ref]);
  assert.deepEqual(args.slice(entry + 3, entry + 8), ['-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp', 'GIT_ALLOW_PROTOCOL=file', 'bash']);
  const inner = args.slice(args.indexOf('bash', entry) + 1);
  assert.deepEqual(inner.slice(-4), ['testreihe', '/factory/openai-worker', 'access.test.ts', 'main.test.ts']);

  // Auswahl lokal ausführen, mit gefälschtem node, das seine Argumente meldet.
  const dir = mkdtempSync(join(tmpdir(), 'testreihe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const suite = join(dir, 'suite');
  mkdirSync(bin);
  mkdirSync(join(suite, 'sub'), { recursive: true });
  writeFileSync(join(bin, 'node'), '#!/bin/bash\nprintf "node %s\\n" "$*"\n', { mode: 0o700 });
  for (const file of ['access.test.ts', 'main.test.ts', 'sub/tief.test.mjs', 'helfer.ts', 'fake-api.ts']) writeFileSync(join(suite, file), '');
  const runInner = (dirArg: string, expected: string[]) => spawnSync('bash', [...inner.slice(0, inner.indexOf('testreihe') + 1), dirArg, ...expected],
    { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}` } });
  const ok = runInner(suite, ['access.test.ts', 'main.test.ts']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^node --experimental-strip-types --no-warnings --test --test-reporter=tap \.\/access\.test\.ts \.\/main\.test\.ts \.\/sub\/tief\.test\.mjs$/m);
  assert.match(ok.stdout, /3 Testdateien/);
  const missing = runInner(suite, ['access.test.ts', 'worker.test.ts']);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /erwartete Testdatei fehlt: .*worker\.test\.ts/);
  assert.doesNotMatch(missing.stdout, /^node /m);
  mkdirSync(join(dir, 'leer'));
  const empty = runInner(join(dir, 'leer'), []);
  assert.equal(empty.status, 3);
  assert.match(empty.stderr, /keine Testdateien/);
  const absent = runInner(join(dir, 'fehlt'), []);
  assert.equal(absent.status, 3);
  assert.match(absent.stderr, /Ordner .* fehlt/);
});

test('Prüfdatei: notes sind erlaubte Begleittexte; nur eine nicht leere Liste nicht leerer Texte', (t) => {
  const ok = fixture(t, { EXIT_1: '1' });
  ok.writeChecks({ version: 1, notes: ['image/openai/ läuft im Worker.'], checks: [negativeInContainer] });
  const good = ok.run([ref, ok.checksFile, ok.out]);
  assert.equal(good.status, 0, good.stderr);
  for (const notes of [[], [''], [7], 'text', [['x']]]) {
    const f = fixture(t);
    f.writeChecks({ version: 1, notes, checks: [negativeInContainer] });
    const result = f.run([ref, f.checksFile, f.out]);
    assert.notEqual(result.status, 0, JSON.stringify(notes));
    assert.match(result.stderr, /Prüfdatei ungültig.*notes/, JSON.stringify(notes));
    assert.doesNotMatch(result.trace, /docker/);
  }
});

test('Testreihe: ungültige Felder werden vor jedem Docker-Aufruf abgelehnt', (t) => {
  const suite = { name: 's', test_suite: '/factory/openai-worker' };
  for (const bad of [
    { ...suite, test_suite: 'factory/openai-worker' },
    { ...suite, test_suite: '/factory/../etc' },
    { ...suite, test_suite: '/factory/x y' },
    { ...suite, test_suite: 7 },
    { ...suite, test_files: [] },
    { ...suite, test_files: ['../x.test.ts'] },
    { ...suite, test_files: ['/abs.test.ts'] },
    { ...suite, test_files: 'a.test.ts' },
    { ...suite, argv: ['node'] },
    { ...suite, expect: 'fail' },
    { ...suite, output_contains: 'ok' },
    { ...suite, exit_code: 0 },
    { ...suite, profile: 'admin' },
    { ...suite, timeout_seconds: 601 },
  ]) {
    const f = fixture(t);
    f.writeChecks({ version: 1, checks: [bad, negativeInContainer] });
    const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
    assert.notEqual(result.status, 0, JSON.stringify(bad));
    assert.match(result.stderr, /Prüfdatei ungültig/, JSON.stringify(bad));
    assert.doesNotMatch(result.trace, /docker/);
  }
  // root-Testreihe ohne Schalter: Abbruch wie bei jedem root-Check.
  const f = fixture(t);
  f.writeChecks(suiteChecks);
  const result = f.run([ref, f.checksFile, f.out]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /suite-worker/);
  assert.doesNotMatch(result.trace, /docker/);
});

test('checks/30.json: Testreihe image/openai-worker im root-Profil mit allen Testdateien; image/openai benannt im Worker', (t) => {
  const repoRoot = new URL('..', import.meta.url).pathname;
  const content = readFileSync(join(repoRoot, 'checks', '30.json'), 'utf8');
  const spec = JSON.parse(content) as { checks: { name: string; test_suite?: string; test_files?: string[]; profile?: string; argv?: string[] }[] };
  // Entscheidung A (#49, 11.12.2026): image/openai/ läuft nicht im Abbild, sondern im Worker gegen 8c8ad1b (laeufer-pruefung.ts).
  assert.ok(!spec.checks.some((c) => c.test_suite === '/factory/openai' || c.name === 'testreihe-openai'), 'keine Testreihe /factory/openai im Abbild');
  const notes = (JSON.parse(content) as { notes?: string[] }).notes ?? [];
  const text = notes.join('\n');
  assert.match(text, /image\/openai\/.*Worker.*8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919/s);
  assert.match(text, /sha256:a7d9a38934ac9dd302cfe6cff592f281a50b05d6390ea30d22db340a95788fa1/);
  assert.match(text, /phasen\.test\.ts.*Z\. 48.*Nachweis 1/s);
  assert.match(text, /nachbau-e2e\.test\.ts.*Z\. 53.*Nachweis 1/s);
  for (const [folder, inImage] of [['image/openai-worker', '/factory/openai-worker']]) {
    const suites = spec.checks.filter((c) => c.test_suite === inImage);
    assert.equal(suites.length, 1, `genau eine Testreihe für ${inImage}`);
    assert.equal(suites[0].profile, 'root', inImage);
    const inRepo = readdirSync(join(repoRoot, folder)).filter((name) => /\.test\.(ts|mts|js|mjs)$/.test(name)).sort();
    assert.ok(inRepo.length > 0);
    assert.deepEqual([...(suites[0].test_files ?? [])].sort(), inRepo, `${inImage}: erwartete Dateien = alle Testdateien in ${folder}`);
  }
  // Die frühere Teilmenge ist in den Testreihen aufgegangen.
  assert.ok(!spec.checks.some((c) => c.name === 'openai-worker-paket-tests'));
  // Die echte Prüfdatei ist für das Skript gültig (mit Schalter, simuliertes docker).
  const f = fixture(t);
  f.writeChecks(content);
  const result = f.run(['--root-profile', ref, f.checksFile, f.out]);
  assert.doesNotMatch(result.stderr, /Prüfdatei ungültig/);
  assert.ok(existsSync(join(f.out, 'result.json')), result.stderr);
});

// Nachweis 1 für #30 (#69): Rechtewechsel root → pwuser im root-Profil, geprüft an der echten Prüfdatei checks/30.json.
type Check30 = { name: string; argv?: string[]; test_suite?: string; builtin?: string; expect?: string; exit_code?: number; output_contains?: string; profile?: string };
const checks30Raw = readFileSync(new URL('../checks/30.json', import.meta.url), 'utf8');
const checks30: { version: number; checks: Check30[] } = JSON.parse(checks30Raw);
const positiveName = 'rechtewechsel-werkzeug-als-pwuser';
const counterName = 'gegenprobe-pwuser-schreibt-nicht-in-root-pfad';
const measurement = 'Werkzeug-Messung (pwuser 1001:1001): Uid 1001 1001 1001 1001, Gid 1001 1001 1001 1001, CapEff 0000000000000000, NoNewPrivs 1';
const denied = "touch: cannot touch '/tmp/sf69-root-eigen/pwuser-probe': Permission denied";
const check30 = (name: string) => checks30.checks.find((c) => c.name === name)!;
// Containernummer im simulierten docker (EXIT_<n>/OUT_<n>): Position unter den Checks mit Container (Befehl oder Testreihe).
const inContainer = (c: Check30) => Boolean(c.argv || c.test_suite);
const containerNo = (name: string) => checks30.checks.filter(inContainer).findIndex((c) => c.name === name) + 1;
// Simulierte Ausgaben, bei denen jeder Check von checks/30.json grün ist.
function green30(): Env {
  const env: Env = {};
  for (const c of checks30.checks.filter(inContainer)) {
    const n = containerNo(c.name);
    env[`EXIT_${n}`] = String(c.exit_code ?? (c.expect === 'fail' ? 1 : 0));
    env[`OUT_${n}`] = c.test_suite ? tapGreen : c.output_contains ?? '';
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
  // Befehls-Checks im root-Profil; die Testreihen (#70) laufen ebenfalls als root.
  assert.deepEqual(checks30.checks.filter((c) => c.profile === 'root' && c.argv).map((c) => c.name).sort(), [counterName, positiveName].sort());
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
  assert.deepEqual(json.checks.filter((c) => (c as SuiteResult).profile === 'root' && !(c as SuiteResult).test_suite).map((c) => [c.name, c.result]),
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

// Lesbarkeits-Prüfdatei (#51/#62): Job-Image als pwuser lesbar, factory-report aufrufbar.
const readabilityFile = new URL('../checks/51.json', import.meta.url).pathname;
type ReadabilityCheck = { name: string; argv?: string[]; expect?: string; exit_code?: number; output_contains?: string; user?: string; builtin?: string };
const readability = (): { version: number; checks: ReadabilityCheck[] } => JSON.parse(readFileSync(readabilityFile, 'utf8'));
const byName = (name: string) => readability().checks.find((c) => c.name === name)!;

test('Lesbarkeits-Prüfdatei prüft als pwuser: nichts unlesbar unter /factory und /usr/local/bin, factory-report → Exit 2, plus Negativfall', () => {
  const { version, checks } = readability();
  assert.equal(version, 1);
  const files = byName('nichts-unlesbar-fuer-pwuser');
  assert.equal(files.user, 'pwuser');
  assert.equal(files.expect ?? 'pass', 'pass');
  assert.deepEqual(files.argv!.slice(-2), ['/factory', '/usr/local/bin']);
  const report = byName('factory-report-unbekannter-stand');
  assert.equal(report.user, 'pwuser');
  assert.equal(report.expect ?? 'pass', 'pass');
  assert.equal(report.exit_code, 2);
  assert.equal(report.output_contains, 'Unbekannter Stand');
  // Ohne Netz (--network none ohnehin) und ohne gh-Zugang: leere Umgebung, direkter Aufruf des Skripts im Image.
  assert.deepEqual(report.argv!.slice(0, 2), ['/usr/bin/env', '-i']);
  assert.ok(report.argv!.includes('/usr/local/bin/factory-report'));
  assert.ok(!report.argv!.some((a) => /GH_|GITHUB|TOKEN/.test(a)));
  // Negativfall im Container: dieselbe Lesbarkeitsprobe muss eine für pwuser unlesbare Datei melden.
  const negative = checks.filter((c) => c.argv && c.expect === 'fail');
  assert.ok(negative.length >= 1);
  assert.ok(negative.every((c) => c.user === 'pwuser'));
  assert.ok(checks.some((c) => c.builtin === 'wrong-digest'));
});

function readabilityRun(t: { after: (fn: () => void) => void }, env: Env) {
  const f = fixture(t, env);
  f.writeChecks(readFileSync(readabilityFile, 'utf8'));
  const result = f.run([ref, f.checksFile, f.out]);
  return { result, json: existsSync(join(f.out, 'result.json')) ? readChecks(f.out) : undefined };
}
// Simulierte Ausgaben eines lesbaren Images: Check 1 Lesbarkeit, 2 factory-report, 3 Negativfall.
const readableImage: Env = {
  EXIT_1: '0', OUT_1: 'Alles lesbar für Nutzer pwuser unter: /factory /usr/local/bin',
  EXIT_2: '2', OUT_2: "Unbekannter Stand 'unbekannt'. Erlaubt: checking approved …",
  EXIT_3: '1', OUT_3: 'Unlesbar für Nutzer pwuser:\n/etc/shadow',
};

test('Lesbarkeits-Prüfdatei: lesbares Image ist grün, alle Container laufen als pwuser', (t) => {
  const { result, json } = readabilityRun(t, readableImage);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(json!.result, 'pass');
  const creates = result.trace.split('\n').filter((line) => line.startsWith('docker create '));
  assert.equal(creates.length, 3);
  for (const line of creates) assert.ok(line.includes(' --network none --user pwuser --cap-drop ALL --read-only '), line);
  assert.deepEqual(json!.checks.filter((c) => !c.builtin).map((c) => c.user), ['pwuser', 'pwuser', 'pwuser']);
});

test('Lesbarkeits-Prüfdatei: unlesbare Datei macht das Ergebnis rot und nennt den Pfad', (t) => {
  const { result, json } = readabilityRun(t, { ...readableImage, EXIT_1: '1',
    OUT_1: 'Unlesbar für Nutzer pwuser:\n/usr/local/bin/factory-report\n/factory/openai-worker/main.ts' });
  assert.equal(result.status, 1);
  assert.equal(json!.result, 'fail');
  const files = json!.checks.find((c) => c.name === 'nichts-unlesbar-fuer-pwuser')!;
  assert.equal(files.result, 'fail');
  assert.match(files.output, /\/usr\/local\/bin\/factory-report/);
});

test('Lesbarkeits-Prüfdatei: factory-report ohne Exit 2 macht das Ergebnis rot', (t) => {
  for (const env of [
    { EXIT_2: '126', OUT_2: 'bash: /usr/local/bin/factory-report: Permission denied' },
    { EXIT_2: '0', OUT_2: 'Unbekannter Stand' },
    { EXIT_2: '2', OUT_2: 'Zusammenfassung fehlt' },
  ]) {
    const { result, json } = readabilityRun(t, { ...readableImage, ...env });
    assert.equal(result.status, 1, JSON.stringify(env));
    assert.equal(json!.checks.find((c) => c.name === 'factory-report-unbekannter-stand')!.result, 'fail', JSON.stringify(env));
  }
});

test('Lesbarkeitsprobe der Prüfdatei erkennt echte unlesbare Dateien und Ordner (lokal, ohne Docker)', { skip: process.getuid?.() === 0 && 'als root ist alles lesbar' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lesbarkeit-'));
  t.after(() => {
    spawnSync('chmod', ['-R', 'u+rwx', dir]);
    rmSync(dir, { recursive: true, force: true });
  });
  // Probe genau wie in der Prüfdatei, nur mit eigenen Pfaden statt /factory und /usr/local/bin.
  const argv = byName('nichts-unlesbar-fuer-pwuser').argv!;
  const probe = (...paths: string[]) => spawnSync(argv[0], [...argv.slice(1, -2), ...paths], { encoding: 'utf8' });
  const ok = join(dir, 'ok');
  mkdirSync(join(ok, 'sub'), { recursive: true });
  writeFileSync(join(ok, 'sub', 'skript'), 'x', { mode: 0o755 });
  const green = probe(ok);
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.match(green.stdout, /Alles lesbar für Nutzer /);

  const bad = join(dir, 'bad');
  mkdirSync(join(bad, 'nur-x'), { recursive: true });
  // Wie 711 für Fremde: ausführbar, aber nicht lesbar (hier für den Eigentümer nachgestellt).
  writeFileSync(join(bad, 'factory-report'), 'x', { mode: 0o311 });
  writeFileSync(join(bad, 'openai.json'), 'x', { mode: 0o200 });
  spawnSync('chmod', ['311', join(bad, 'nur-x')]);
  const red = probe(ok, bad);
  assert.equal(red.status, 1, red.stdout + red.stderr);
  assert.match(red.stdout, /^Unlesbar für Nutzer /);
  for (const name of ['factory-report', 'openai.json', 'nur-x']) assert.ok(red.stdout.includes(join(bad, name)), `${name} fehlt: ${red.stdout}`);
  assert.ok(!red.stdout.includes(join(ok, 'sub', 'skript')));
});
