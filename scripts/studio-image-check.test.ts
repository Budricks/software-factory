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
  assert.deepEqual(json.checks, [
    { name: 'node-version', expect: 'pass', user: '65532:65532', exit_code: 0, result: 'pass', output: 'v22.1.0', output_truncated: false },
    { name: 'kein-schreibzugriff', expect: 'fail', user: '65532:65532', exit_code: 1, result: 'pass', output: 'touch: /etc/x: Read-only file system', output_truncated: false },
    { name: 'falscher-digest', expect: 'fail', builtin: 'wrong-digest', exit_code: 1, result: 'pass',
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
  assert.ok(creates[1].includes(' --network none --user pwuser --read-only '), creates[1]);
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
  for (const line of creates) assert.ok(line.includes(' --network none --user pwuser --read-only '), line);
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
