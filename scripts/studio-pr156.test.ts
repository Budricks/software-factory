import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const sha = '174f27ddf9eb3c27a714dac4a3f5b1e5e4197a19';
const script = new URL('./studio-pr156.sh', import.meta.url).pathname;

function fixture(t: { after: (fn: () => void) => void }, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-pr156-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mock = (name: string, code: string) => writeFileSync(join(dir, name), `#!/bin/bash\nset -eu\n${code}\n`, { mode: 0o700 });
  mock('git', `printf 'git %s\\n' "$*" >> "$TRACE"
case "$3" in rev-parse) echo "$TEST_SHA";; archive) tar -cf - --files-from /dev/null;; esac`);
  mock('docker', `[[ "$1 $2" == '--context colima-factory' ]]; shift 2
printf 'docker %s\\n' "$*" >> "$TRACE"
case "$*" in
  'version --format '* ) echo "\${ENGINE:-28.5.2}";;
  'image inspect --format '* ) echo 174f27ddf9eb3c27a714dac4a3f5b1e5e4197a19;;
  'network create '* ) echo net-id;;
  'create '*'--name sf-studio-pr156-app '* ) echo app-id;;
  'create '*'--name sf-studio-pr156-proxy '* ) echo proxy-id;;
  'cp '* ) cp "$2" "$CONFIG";;
  'network connect '* ) [[ "\${FAIL_CONNECT:-0}" == 0 ]];;
  'container inspect '* | 'network inspect '* ) echo 'fremd-id fremd-label';;
esac`);
  mock('htpasswd', `printf 'preview:$2y$12$%053d\\n' 0`);
  mock('sleep', ':');
  mock('lsof', `echo 'p123'; echo "n\${MAC_BIND:-127.0.0.1}:4156"`);
  mock('curl', `[[ "\${LOCAL_401:-1}" == 1 ]] || exit 7
printf 'HTTP/1.1 401 Unauthorized\\r\\nWWW-Authenticate: Basic realm="PR156 Studio Demo"\\r\\n\\r\\n'`);
  mock('tailscale', `printf 'tailscale %s\\n' "$*" >> "$TRACE"
case "$1 $2" in
  'serve status') echo "$SERVE_CONFIG";;
  'status --json') echo '{"Self":{"DNSName":"studio.example.ts.net."}}';;
  *) exit 9;; # simuliert abgebrochenen Serve-Prozess ohne Live-Listener
esac`);
  return (args: string[]) => {
    const trace = join(dir, 'trace');
    const config = join(dir, 'config');
    writeFileSync(trace, '');
    const result = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, TRACE: trace, CONFIG: config,
      TEST_SHA: sha, SERVE_CONFIG: '{}', ...overrides,
    } });
    return { ...result, trace: readFileSync(trace, 'utf8'), config: () => readFileSync(config, 'utf8') };
  };
}

test('Build archiviert nur den Sollcommit; abweichender SHA erreicht Docker nicht', (t) => {
  const bad = fixture(t, { TEST_SHA: 'fremder-sha' })(['build', '/app-repo']);
  assert.notEqual(bad.status, 0);
  assert.doesNotMatch(bad.trace, /archive|docker/);
  const ok = fixture(t)(['build', '/app-repo']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.trace, new RegExp(`git -C /app-repo archive ${sha}\\n`));
  assert.match(ok.trace, /docker build .*sf-studio-pr156/);
});

test('nur Proxy auf Loopback veröffentlicht; HTTPS-Serve und Rückbau bleiben separat', (t) => {
  const result = fixture(t)(['serve']);
  assert.equal(result.status, 9, result.stderr);
  assert.match(result.trace, /network create --internal --opt com\.docker\.network\.bridge\.gateway_mode_ipv4=isolated/);
  const app = result.trace.split('\n').find((line) => line.includes('--name sf-studio-pr156-app'))!;
  assert.match(app, /--network net-id/);
  assert.match(app, /7200 npm run start:demo/);
  assert.match(result.trace, /\/bin\/busybox caddy:2-alpine timeout -s KILL 7200/);
  assert.doesNotMatch(app, /--publish|--env-file|--volume|sf\.preview/);
  assert.match(result.trace, /--publish 127\.0\.0\.1:4156:8080/);
  assert.match(result.trace, /network connect net-id proxy-id[\s\S]*tailscale serve --https=8443 http:\/\/127\.0\.0\.1:4156/);
  assert.match(result.trace, /docker rm -f proxy-id\ndocker rm -f app-id\ndocker network rm net-id/);
  assert.match(result.stdout, /https:\/\/studio\.example\.ts\.net:8443\//);
  assert.match(result.config(), /basic_auth bcrypt "PR156 Studio Demo" \{\n\s+preview \$2y\$12\$/);
  assert.match(result.config(), /reverse_proxy sf-studio-pr156-app:3000 \{\n\s+header_up -Authorization\n\s+header_up X-Forwarded-Proto https/);
  assert.doesNotMatch(result.trace + result.stdout + result.stderr, /\$2y\$/);
});

test('Teilstartfehler räumt nur eigene IDs auf und veröffentlicht keinen Serve-Endpunkt', (t) => {
  const result = fixture(t, { FAIL_CONNECT: '1' })(['serve']);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.trace, /tailscale serve --https/);
  assert.match(result.trace, /docker rm -f proxy-id\ndocker rm -f app-id\ndocker network rm net-id/);
});

test('fehlender macOS-Forward und alte Docker Engine verhindern die Aktivierung', (t) => {
  const refused = fixture(t, { LOCAL_401: '0', SERVE_CONFIG: 'null' })(['serve']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /401-Challenge nicht an/);
  assert.doesNotMatch(refused.trace, /tailscale serve --https/);
  assert.match(refused.trace, /docker rm -f proxy-id\ndocker rm -f app-id\ndocker network rm net-id/);
  const exposed = fixture(t, { MAC_BIND: '*' })(['serve']);
  assert.notEqual(exposed.status, 0);
  assert.match(exposed.stderr, /nicht eindeutig auf Loopback/);
  assert.doesNotMatch(exposed.trace, /tailscale serve --https/);
  const old = fixture(t, { ENGINE: '27.5.1' })(['serve']);
  assert.notEqual(old.status, 0);
  assert.doesNotMatch(old.trace, /docker (create|network create)|tailscale/);
});

test('App-Image setzt lokale SQLite und deaktivierte Zeitpläne, baut ohne Netzwerk', () => {
  const dockerfile = readFileSync(new URL('./studio-pr156.Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /ZEITGEBER=aus/);
  assert.match(dockerfile, /TAGESABSCHLUSS_ZEITPLAN=aus/);
  assert.match(dockerfile, /DATABASE_URL=file:\/app\/prisma\/pr156-preview.db/);
  assert.match(dockerfile, /RUN --network=none npm run build/);
});

test('belegter Serve-Port bleibt unberührt und Notrückbau löscht keine fremden Objekte', (t) => {
  const result = fixture(t, { SERVE_CONFIG: '{"Foreground":{"other":{"TCP":{"8443":{"HTTPS":true}}}}}' })(['serve']);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.trace, /docker (create|network create|rm)|tailscale serve --https/);
  const stop = fixture(t)(['down']);
  assert.notEqual(stop.status, 0);
  assert.doesNotMatch(stop.trace, /docker (rm|network rm)|tailscale/);
});
