import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Node-TAP wie aus dem bestehenden Containeraufruf, ohne echte Testausführung.
const namen = [
  'Zweite Linie: ein irgendwie durchgesickerter Schlüssel wird aus Werkzeugergebnissen, Verlauf und Ergebnis entfernt',
  'Zweite Linie: API-Fehlertext mit Schlüssel landet geschwärzt in Ergebnis, errTail und Verlauf',
  'Dateiwerkzeuge und Schreiben von Verlauf/Ergebnis laufen über die Rechte-Naht (asUser), Befehle nicht',
  'Auswertung der UID-Probe: Leerzeile vor stderr stört nicht, Treffer, Dateien und Fehlercodes fallen auf',
  'Als root: Werkzeuge laufen als anderer Nutzer und können weder Umgebung, /proc noch Speicher des Arbeiters lesen',
  'OpenAI-Lauf über den Entrypoint: Werkzeuge finden den Schlüssel nirgends, er erscheint in keinem Artefakt',
  'Grenzen aus OPENAI_LIMITS erreichen den Arbeiter; ungültige Werte brechen vor dem Start ab',
  ...['check', 'build', 'accept'].map(phase => `Regulärer Selfhosting-Entrypoint startet seinen Listener selbst: ${phase}`),
  'Selfhosting: bei belegter Origin werden keine Daten an einen fremden Listener gesendet',
  'Selfhosting: synthetische Marker bleiben aus Vorbereitung, Werkzeugen und Artefakten',
  'Selfhosting als root: Zugriff auf Speicher, Umgebung und fd des API-Prozesses gesperrt',
];
function tap(mode: string) {
  const ergebnisse = namen.flatMap((name, i) => {
    const nr = i + 1;
    if ((mode === 'fehlendes-ergebnis' && nr === 7) || (mode === 'ohne-root' && [5, 13].includes(nr))) return [];
    if (mode === 'falscher-root-name' && nr === 5) name += ' (nur Attrappe)';
    const verdict = mode === 'not-ok' && nr === 7 ? 'not ok' : 'ok';
    const skip = mode === 'skip' && nr === 5 ? ' # SKIP nur Nachbau' : '';
    return [`# Subtest: ${name}`, `${verdict} ${mode === 'duplikat' && nr === 7 ? 6 : nr} - ${name}${skip}`,
      '  ---', '  duration_ms: 1.25', "  type: 'test'", '  ...'];
  });
  return [
    ...(mode === 'ohne-header' ? [] : ['TAP version 13']), ...ergebnisse,
    ...(mode === 'abbruch' ? ['Bail out! Nachbau'] : []),
    ...(mode === 'ohne-plan' ? [] : ['1..13']),
    '# tests 13', '# suites 0', '# pass 13', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0',
    ...(mode === 'abgeschnitten' ? [] : ['# duration_ms 16.25']), '',
  ].join('\n');
}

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
if [[ $mode == anderes-image ]]; then id=sha256:${'b'.repeat(64)}; fi
case "$1 $2" in
  'build --pull=false')
    [[ $* == *'--network=default'* && $* == *'--platform=linux/amd64'* ]]; ctx="\${!#}"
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
    cat <<'TAP'
${tap(mode).trimEnd()}
TAP
    ;;
  'container ls') printf '%s\\n' '${'b'.repeat(64)}';;
  'container rm') [[ $mode != cleanupfehler ]];;
  'image ls') if [[ -e image ]]; then echo "$id"; fi;;
  'image rm') rm image;;
  *) exit 99;;
esac
`);
  chmodSync(docker, 0o700);
  const validation = join(dir, 'build-validierung');
  const status = join(validation, 'status.txt');
  const calls = join(bin, 'calls');
  function invoke(output: string, expected: string, ...option: string[]) {
    rmSync(calls, { force: true });
    const r = spawnSync('bash', [paket, repo, expected, output, ...option], { encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: 'nur-nachbau',
        HTTPS_PROXY: 'nur-nachbau', DOCKER_CONTEXT: 'verboten' } });
    assert.ifError(r.error);
    return { ...r, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
      report: existsSync(join(output, 'status.txt')) ? readFileSync(join(output, 'status.txt'), 'utf8') : '' };
  }
  function validate() {
    writeFileSync(join(bin, 'mode'), 'ok');
    const r = invoke(validation, sha, '--build-only');
    writeFileSync(join(bin, 'mode'), mode);
    return r;
  }
  return { out, sha, status, validate, invoke, run(expected = sha, ...option: string[]) {
    if (option.length) return invoke(out, expected, ...option);
    if (!existsSync(status) && mode !== 'geaenderter-launcher' && expected === sha) {
      const r = validate();
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.calls, /^run /m);
    }
    return invoke(out, expected, '--validated-build', status);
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
  assert.equal(again.calls, '', 'Belegordner nicht überschreiben');
  assert.equal(again.report, r.report);
});

test('S-9-Paket: Stufe 2 stoppt bei anderer Image-ID vor dem Root-Aufruf', t => {
  const f = fixture(t, 'anderes-image');
  const validated = f.validate();
  assert.equal(validated.status, 0, validated.report);
  assert.doesNotMatch(validated.calls, /^run /m);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.report, /^result=incomplete\nstage=imagebindung$/m);
  assert.match(r.report, /^image=sha256:b{64}$/m);
  assert.match(r.report, /^expected_image=sha256:a{64}$/m);
  assert.match(r.report, /^test_exit=not-run$/m);
  assert.match(r.calls, /^image rm s9-pruefplatz:/m);
  assert.doesNotMatch(r.calls, /^(run |container )/m);
  assert.equal(existsSync(join(f.out, 'test.tap')), false);
});

test('S-9-Paket: kein Root-Aufruf ohne gültigen Stufe-1-Beleg', t => {
  const ohneModus = fixture(t);
  const usage = ohneModus.invoke(ohneModus.out, ohneModus.sha);
  assert.equal(usage.status, 2);
  assert.equal(usage.calls, '');
  for (const variant of ['fehlt', 'ohne-ID', 'Kurz-ID', 'doppelte-ID', 'falscher-Commit', 'falsches-Archiv', 'Cleanup-Fehler']) {
    const f = fixture(t);
    if (variant !== 'fehlt') {
      assert.equal(f.validate().status, 0);
      const status = readFileSync(f.status, 'utf8');
      const changed = {
        'ohne-ID': status.replace(/^image=.*\n/m, ''),
        'Kurz-ID': status.replace(/^image=.*$/m, 'image=sha256:aaaa'),
        'doppelte-ID': status.replace(/^image=.*$/m, '$&\n$&'),
        'falscher-Commit': status.replace(/^commit=.*$/m, `commit=${'0'.repeat(40)}`),
        'falsches-Archiv': status.replace(/^archive_sha256=.*$/m, `archive_sha256=${'0'.repeat(64)}`),
        'Cleanup-Fehler': status.replace('cleanup_exit=0', 'cleanup_exit=1'),
      }[variant];
      assert.ok(changed);
      writeFileSync(f.status, changed);
    }
    const r = f.invoke(f.out, f.sha, '--validated-build', f.status);
    assert.notEqual(r.status, 0, variant);
    assert.match(r.report, /^result=incomplete\nstage=freigabebindung$/m);
    assert.match(r.report, /^test_exit=not-run$/m);
    assert.equal(r.calls, '', variant);
  }
});

const tapFehler = ['skip', 'ohne-root', 'fehlendes-ergebnis', 'duplikat', 'ohne-header', 'ohne-plan',
  'abbruch', 'not-ok', 'falscher-root-name', 'abgeschnitten'];
for (const mode of ['buildfehler', 'falsches-label', 'image-volume', 'testfehler', ...tapFehler, 'loglimit', 'cleanupfehler']) {
  test(`S-9-Paket: ${mode} bleibt ohne positiven Beleg (CLI-Nachbau)`, t => {
    const f = fixture(t, mode), r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.report, /^result=incomplete$/m);
    if (tapFehler.includes(mode)) assert.match(r.report, /^stage=tap-auswertung$/m);
    assert.match(r.calls, /^image rm s9-pruefplatz:/m);
    if (['buildfehler', 'falsches-label', 'image-volume'].includes(mode)) assert.doesNotMatch(r.calls, /^run /m);
    if (mode === 'loglimit') assert.ok(readFileSync(join(f.out, 'test.tap')).length <= 8 * 1024 * 1024);
    if (mode === 'cleanupfehler') assert.match(r.report, /^cleanup_exit=1$/m);
  });
}

test('S-9-Paket: Offline-Buildvalidierung prüft und bereinigt das Image, startet aber keinen Container', t => {
  const f = fixture(t), r = f.run(f.sha, '--build-only');
  assert.equal(r.status, 0, `${r.stderr}\n${r.report}`);
  assert.match(r.report, /^result=build-only-complete\nstage=build-validiert$/m);
  assert.match(r.report, /^build_exit=0\ntest_exit=not-run\ncleanup_exit=0$/m);
  assert.match(r.calls, /^image inspect /m);
  assert.match(r.calls, /^image rm s9-pruefplatz:/m);
  assert.doesNotMatch(r.calls, /^(run |container )/m);
  assert.equal(existsSync(join(f.out, 'test.tap')), false);
});

test('S-9-Paket: auch im reinen Buildmodus wird ein Cache-/Buildfehler nicht übergangen', t => {
  const f = fixture(t, 'buildfehler'), r = f.run(f.sha, '--build-only');
  assert.notEqual(r.status, 0);
  assert.match(r.report, /^result=incomplete\nstage=build$/m);
  assert.doesNotMatch(r.calls, /^(run |container )/m);
  assert.match(r.calls, /^image rm s9-pruefplatz:/m);
});

test('S-9-Paket: Kurz-SHA, unbekannter Commit und unbekannte Option erreichen Docker nicht', t => {
  for (const [v, ...option] of [['HEAD'], ['0'.repeat(40)], [undefined, '--unbekannt']] as const) {
    const r = fixture(t).run(v, ...option);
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
