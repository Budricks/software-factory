import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Lokaler CLI-Nachbau; niemals Docker, Root-Fälle oder einen Build starten.
function fixture(t: { after: (fn: () => void) => void }, mode = 'ok') {
  const dir = mkdtempSync(join(tmpdir(), 's9-nachbau-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), bin = join(dir, 'bin'), out = join(dir, 'beleg');
  mkdirSync(repo); mkdirSync(bin); mkdirSync(join(repo, 'image')); mkdirSync(join(repo, 'scripts'));
  const paket = join(repo, 'scripts/s9-pruefplatz.sh');
  copyFileSync('scripts/s9-pruefplatz.sh', paket);
  copyFileSync('image/zugangstrennung-pruefen.sh', join(repo, 'image/zugangstrennung-pruefen.sh'));
  writeFileSync(join(repo, 'image/Dockerfile'), 'archiv-stand\n');
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q'); git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Paket');
  const sha = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'image/Dockerfile'), 'NICHT aus dem Archiv\n');
  writeFileSync(join(repo, 'image/zugangstrennung-pruefen.sh'), 'exit 83\n');
  writeFileSync(join(repo, 'nicht-archiviert'), 'nur Arbeitsbaum');
  if (mode === 'geaenderter-launcher') writeFileSync(paket, `${readFileSync(paket, 'utf8')}\n# Nicht im Commit\n`);
  writeFileSync(join(bin, 'mode'), mode);
  const docker = join(bin, 'docker');
  writeFileSync(docker, `#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
printf '%s\\n' "$*" >> calls
mode=$(cat mode)
[[ $DOCKER_HOST == unix:///var/run/docker.sock && ! -v GH_TOKEN && ! -v HTTPS_PROXY && ! -v DOCKER_CONTEXT ]]
id=sha256:${'a'.repeat(64)}
case "$1 $2" in
  'build --pull=false')
    [[ $* == *'--network=none'* && $* == *'--platform=linux/amd64'* ]]; ctx="\${!#}"
    [[ $(cat "$ctx/image/Dockerfile") == archiv-stand && ! -e "$ctx/nicht-archiviert" && ! -e "$ctx/.git" ]]
    [[ $* == *org.opencontainers.image.revision=${sha}* ]]
    touch image; echo 'Build-Nachbau'; [[ $mode != buildfehler ]];;
  'image inspect')
    case "$mode" in
      falsches-label) echo "$id ${'f'.repeat(40)} linux/amd64 0";;
      image-volume) echo "$id ${sha} linux/amd64 1";;
      *) echo "$id ${sha} linux/amd64 0";;
    esac;;
  'run --rm')
    [[ $* == *'--pull=never --network none --user 0:0 --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL --security-opt no-new-privileges'* ]]
    [[ $* == *"--entrypoint node $id --experimental-strip-types"* && $* == *'--name s9-'* && $* == *'--label io.software-factory.s9=s9-'* ]]
    [[ $* != *'--mount'* && $* != *' -v '* && $* != *' --env'* ]]
    if [[ $mode == testfehler ]]; then echo 'Test abgebrochen'; exit 9; fi
    if [[ $mode == loglimit ]]; then exec head -c 9000000 /dev/zero; fi
    if [[ $mode != ohne-root ]]; then
      echo 'ok 5 - Als root: Werkzeuge laufen als anderer Nutzer'
      echo 'ok 13 - Selfhosting als root: Zugriff auf Speicher, Umgebung und fd des API-Prozesses gesperrt'
    fi
    printf '# tests 13\\n# pass 13\\n# fail 0\\n# cancelled 0\\n# skipped %s\\n# todo 0\\n' "$([[ $mode == skip ]] && echo 1 || echo 0)";;
  'container ls') printf '%s\\n' '${'b'.repeat(64)}';;
  'container rm') [[ $mode != cleanupfehler ]];;
  'image ls') if [[ -e image ]]; then echo "$id"; fi;;
  'image rm') rm image;;
  *) exit 99;;
esac
`);
  chmodSync(docker, 0o700);
  return { out, sha, run(expected = sha) {
    const r = spawnSync('bash', [paket, repo, expected, out], { encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: 'nur-nachbau',
        HTTPS_PROXY: 'nur-nachbau', DOCKER_CONTEXT: 'verboten' } });
    assert.ifError(r.error);
    return { ...r, calls: existsSync(join(bin, 'calls')) ? readFileSync(join(bin, 'calls'), 'utf8') : '',
      report: existsSync(join(out, 'status.txt')) ? readFileSync(join(out, 'status.txt'), 'utf8') : '' };
  } };
}

test('S-9-Paket: Archiv, Build, vollständige Image-ID, Test und eigene Bereinigung (nur CLI-Nachbau)', t => {
  const f = fixture(t), r = f.run();
  assert.equal(r.status, 0, `${r.stderr}\n${r.report}`);
  assert.match(r.report, /^result=test-complete$/m);
  assert.match(r.report, new RegExp(`^revision=${f.sha}$`, 'm'));
  assert.match(r.report, /^archive_sha256=[0-9a-f]{64}$/m);
  assert.match(r.report, /^build_exit=0\ntest_exit=0\ncleanup_exit=0$/m);
  assert.match(r.calls, /container rm -f [b]{64}\nimage ls.*\nimage rm s9-pruefplatz:/);
  assert.deepEqual(readFileSync(join(f.out, 'build.log'), 'utf8'), 'Build-Nachbau\n');
  assert.match(readFileSync(join(f.out, 'test.tap'), 'utf8'), /# skipped 0/);
  const again = f.run();
  assert.notEqual(again.status, 0);
  assert.equal(again.calls, r.calls, 'Belegordner nicht überschreiben');
});

for (const mode of ['buildfehler', 'falsches-label', 'image-volume', 'testfehler', 'skip', 'ohne-root', 'loglimit', 'cleanupfehler']) {
  test(`S-9-Paket: ${mode} bleibt ohne positiven Beleg (CLI-Nachbau)`, t => {
    const f = fixture(t, mode), r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.report, /^result=incomplete$/m);
    assert.match(r.calls, /^image rm s9-pruefplatz:/m);
    if (['buildfehler', 'falsches-label', 'image-volume'].includes(mode)) assert.doesNotMatch(r.calls, /^run /m);
    if (mode === 'loglimit') assert.ok(readFileSync(join(f.out, 'test.tap')).length <= 8 * 1024 * 1024);
    if (mode === 'cleanupfehler') assert.match(r.report, /^cleanup_exit=1$/m);
  });
}

test('S-9-Paket: Kurz-SHA und unbekannter Commit erreichen Docker nicht', t => {
  for (const v of ['HEAD', '0'.repeat(40)]) {
    const r = fixture(t).run(v);
    assert.notEqual(r.status, 0);
    assert.equal(r.calls, '');
  }
});

test('S-9-Paket: ein gegenüber dem Archiv veränderter Launcher erreicht Docker nicht', t => {
  const r = fixture(t, 'geaenderter-launcher').run();
  assert.notEqual(r.status, 0);
  assert.equal(r.calls, '');
  assert.match(r.report, /^stage=archiv$/m);
});
