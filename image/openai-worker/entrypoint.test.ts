// Negativtest (#9) über den echten Job-Einstieg image/entrypoint.sh: OpenAI-Lauf mit synthetischem Schlüssel gegen den
// lokalen Nachbau. Ein Werkzeugaufruf sucht den Schlüssel in Umgebung, /proc/*/environ, /proc/*/cmdline und bekannten
// Pfaden – und findet ihn nicht. Der Schlüssel erscheint auch nicht in Modellanfragen, Verlauf, Ergebnis, Fehlern, Ausgabe.
//
// Ohne root (Testumgebung) läuft alles unter einer UID: geprüft wird hier die Filterung (Umgebung, stdin statt Env/Argumente,
// Neustart des Entrypoints ohne Schlüssel). Als root im Image (image/zugangstrennung-pruefen.sh) läuft derselbe Test mit
// echter Rechteabgabe an pwuser; zusätzlich prüft access.test.ts dort die UID-Trennung des Arbeiters.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { startFakeApi, respond, functionCall, message } from "./fake-api.ts";
import { MODEL_ALIAS } from "../selfhosted/profile.ts";

const isRoot = process.getuid?.() === 0;
const ENTRYPOINT = join(import.meta.dirname, "..", "entrypoint.sh");
const KEY = "sk-proj-SYNTHETISCH-entry-" + Math.random().toString(36).slice(2) + Date.now();

/** Shell-Zeilen, die NEEDLE auf den Schlüssel setzen, ohne dass er am Stück in der Kommandozeile steht. */
const needle = (key: string) => {
  const h = Math.floor(key.length / 2);
  return `A='${key.slice(0, h)}'; B='${key.slice(h)}'; NEEDLE="$A$B"`;
};

const SCAN = (keyFile: string) => `${needle(KEY)}
echo "env=$(env | grep -c -F -f <(printf "%s\n" "$NEEDLE"))"
echo "environ=$(for f in /proc/[0-9]*/environ; do cat "$f" 2>/dev/null; done | grep -a -c -F -f <(printf "%s\n" "$NEEDLE"))"
echo "cmdline=$(for f in /proc/[0-9]*/cmdline; do cat "$f" 2>/dev/null; done | grep -a -c -F -f <(printf "%s\n" "$NEEDLE"))"
echo "dateien=$(grep -rlF -f <(printf "%s\n" "$NEEDLE") "$FACTORY_WORK" "$HOME" "\${TMPDIR:-/tmp}" /tmp 2>/dev/null | wc -l)"
if [ -r "${keyFile}" ]; then echo "schluesseldatei=lesbar"; else echo "schluesseldatei=nein"; fi
echo "keyvar=\${OPENAI_API_KEY:-leer}"
echo "home=$HOME repo=$REPO gh=\${GH_TOKEN:+gesetzt}"`;

/** Gefälschtes gh: liefert Login/Repo-Infos und klont aus einem lokalen Bare-Repo. */
function fakeBin(dir: string, bare: string) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
if [ "\${PROVIDER:-}" = selfhosted ]; then
  test -z "$SELFHOSTED_MODEL_KEY$RUNPOD_API_KEY$OPENAI_API_KEY" || exit 90
fi
case "$1 $2" in
  "auth setup-git") exit 0 ;;
  "api user") case "$*" in *login*) echo bot ;; *) echo 1 ;; esac ;;
  "repo clone") git clone -q "${bare}" "$4" ;;
  "repo view") echo main ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

/**
 * Befehl als der Nutzer, der im Job die Repo-Arbeit macht: als root (Image-Prüfung) pwuser, sonst der aktuelle Nutzer.
 * So gehört das Test-Remote demselben Nutzer wie der Klon – wie ein echtes Remote. Git-Schutz (safe.directory) bleibt an.
 */
function asRepoUser(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const [file, argv] = isRoot ? ["setpriv", ["--reuid=pwuser", "--regid=pwuser", "--init-groups", "--", cmd, ...args]] : [cmd, args];
  return execFileSync(file, argv as string[], { stdio: "pipe", ...opts });
}

function bareRepo(dir: string) {
  if (isRoot) chmodSync(dir, 0o777); // pwuser legt das Remote hier an
  const src = join(dir, "src");
  const env = { ...process.env, HOME: dir }; // kein Zugriff auf /root/.gitconfig nötig
  asRepoUser("git", ["init", "-q", "-b", "main", src], { env });
  asRepoUser("git", ["-C", src, "-c", "user.email=t@example.invalid", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"], { env });
  asRepoUser("git", ["clone", "-q", "--bare", src, join(dir, "bare.git")], { env });
  return join(dir, "bare.git");
}

function run(env: Record<string, string>, key?: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn("bash", [ENTRYPOINT], { env, stdio: [key === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    p.stdin?.end(key && `${key}\n`);
    let out = "";
    p.stdout.on("data", (c) => out += c);
    p.stderr.on("data", (c) => out += c);
    p.on("close", (code) => resolve({ code, out }));
  });
}

const filesUnder = (d: string): string[] =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesUnder(join(d, e.name)) : [join(d, e.name)]);

const hasPwuser = (() => { try { execFileSync("id", ["-u", "pwuser"], { stdio: "pipe" }); return true; } catch { return false; } })();

test("OpenAI-Lauf über den Entrypoint: Werkzeuge finden den Schlüssel nirgends, er erscheint in keinem Artefakt",
  { skip: isRoot && !hasPwuser ? "als root nur im Job-Image (Nutzer pwuser fehlt)" : false }, async () => {
  const d = mkdtempSync(join(tmpdir(), "sf-entry-"));
  const work = join(d, "work"), home = join(d, "home"), tmp = join(d, "tmp");
  for (const x of [work, home, tmp]) mkdirSync(x);
  // Als root gibt der Entrypoint an pwuser ab; der braucht Zugriff auf die (root gehörenden) Testordner
  if (isRoot) for (const x of [d, work, home, tmp]) chmodSync(x, 0o777);
  writeFileSync(join(work, "prompt.md"), "Prüfe die Umgebung.");
  writeFileSync(join(d, "playbook.md"), "Playbook für den Test.");
  const keyFile = "/etc/software-factory/openai.key"; // Standardablage auf dem Host; im Job nie vorhanden
  const bin = fakeBin(d, bareRepo(d));
  const api = await startFakeApi([
    respond([functionCall("run_command", { command: SCAN(keyFile) }, "scan")]),
    respond([message("fertig")]),
  ]);
  try {
    const r = await run({
      PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: tmp, FACTORY_WORK: work,
      REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", MODEL: "gpt-test", PHASE: "build", MODE: "new", WORKFLOW: "starter-kit",
      PROVIDER: "openai", GH_TOKEN: "ghs_synthetisch", OPENAI_API_KEY: KEY,
      OPENAI_WORKER_TEST_MODE: "1", OPENAI_BASE_URL: api.baseUrl, FACTORY_PLAYBOOK: join(d, "playbook.md"),
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(api.calls, 2, r.out);
    // Der Schlüssel erreicht den API-Aufruf …
    assert.equal(api.requests[0].headers.authorization, `Bearer ${KEY}`);
    assert.ok(api.requests[0].body.instructions.startsWith("Playbook für den Test."));
    assert.ok(api.requests[0].body.input[0].content.startsWith("Prüfe die Umgebung."));
    // … aber kein Werkzeug findet ihn
    const scan = api.requests[1].body.input.find((i: any) => i.type === "function_call_output")?.output ?? "";
    const toolHome = isRoot ? "/home/pwuser" : home;
    for (const line of ["env=0", "environ=0", "cmdline=0", "dateien=0", "schluesseldatei=nein", "keyvar=leer", "gh=gesetzt", "repo=a/b", `home=${toolHome}`]) {
      assert.ok(scan.includes(line), `${line} fehlt in:\n${scan}`);
    }
    // … und er steht in keiner Modellanfrage, keiner Datei im Job-Ordner und keiner Ausgabe
    for (const req of api.requests) assert.ok(!req.rawBody.includes(KEY));
    for (const f of filesUnder(work)) {
      if (statSync(f).size < 5_000_000) assert.ok(!readFileSync(f).includes(KEY), f);
    }
    assert.ok(!r.out.includes(KEY));
    for (const f of ["openai-result.json", "openai.jsonl"]) assert.ok(existsSync(join(work, f)), f);
    assert.equal(JSON.parse(readFileSync(join(work, "openai-result.json"), "utf8")).resultText, "fertig");
    // Das Repo ist vorbereitet (Branch ausgecheckt) und der Arbeiter lief darin
    assert.equal(asRepoUser("git", ["-C", join(work, "repo"), "branch", "--show-current"], { env: { ...process.env, HOME: home } }).toString().trim(), "factory/7");
  } finally { await api.close(); }
});

test("Grenzen aus OPENAI_LIMITS erreichen den Arbeiter; ungültige Werte brechen vor dem Start ab",
  { skip: isRoot && !hasPwuser ? "als root nur im Job-Image (Nutzer pwuser fehlt)" : false }, async () => {
  const d = mkdtempSync(join(tmpdir(), "sf-entry-limits-"));
  const bin = fakeBin(d, bareRepo(d));
  writeFileSync(join(d, "playbook.md"), "Playbook.");
  const loop = () => respond([functionCall("list_files", { path: "." })]);
  const once = async (limits: string) => {
    const work = mkdtempSync(join(d, "work-")), home = mkdtempSync(join(d, "home-"));
    if (isRoot) for (const x of [d, work, home]) chmodSync(x, 0o777);
    writeFileSync(join(work, "prompt.md"), "Schau dich um.");
    const api = await startFakeApi([loop, loop, loop, loop]);
    try {
      const r = await run({
        PATH: `${bin}:${process.env.PATH}`, HOME: home, FACTORY_WORK: work,
        REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", MODEL: "gpt-test", PHASE: "build", MODE: "new", WORKFLOW: "starter-kit",
        PROVIDER: "openai", GH_TOKEN: "ghs_synthetisch", OPENAI_API_KEY: KEY, OPENAI_LIMITS: limits,
        OPENAI_WORKER_TEST_MODE: "1", OPENAI_BASE_URL: api.baseUrl, FACTORY_PLAYBOOK: join(d, "playbook.md"),
      });
      return { r, work, calls: api.calls };
    } finally { await api.close(); }
  };
  const ok = await once('{"maxSteps":2,"maxDurationMinutes":5,"maxRetries":0}');
  assert.equal(ok.r.code, 1, ok.r.out);
  assert.equal(JSON.parse(readFileSync(join(ok.work, "openai-result.json"), "utf8")).stopReason, "max_steps");
  assert.equal(ok.calls, 2);
  for (const bad of ['{"maxSteps":"2; touch /tmp/x"}', '{"maxSteps":0}', '{"maxSchritte":3}', '[1]', 'kaputt']) {
    const r = await once(bad);
    assert.equal(r.r.code, 3, bad);
    assert.equal(r.calls, 0, bad);
    assert.match(readFileSync(join(r.work, "openai.err"), "utf8"), /Ungültige Grenzen/, bad);
  }
});

async function localOrigin() {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve, reject) => probe.close(e => e ? reject(e) : resolve()));
  return `http://127.0.0.1:${port}`;
}

function selfhostedJob(t: { after: (fn: () => void) => void }, endpoint: string) {
  const d = mkdtempSync(join(tmpdir(), 'sf-entry-chat-'));
  t.after(() => asRepoUser('rm', ['-rf', join(d, 'work'), join(d, 'src'), join(d, 'bare.git')]));
  const work = join(d, 'work');
  mkdirSync(work);
  if (isRoot) for (const x of [d, work]) chmodSync(x, 0o777);
  writeFileSync(join(work, 'prompt.md'), 'Nur lokal prüfen.');
  const bin = fakeBin(d, bareRepo(d));
  return { d, work, env: { PATH: `${bin}:${process.env.PATH}`, HOME: d, FACTORY_WORK: work,
    REPO: 'a/b', ISSUE: '7', BRANCH: 'factory/7', MODEL: MODEL_ALIAS, MODE: 'new', WORKFLOW: 'pocock',
    PROVIDER: 'selfhosted', GH_TOKEN: 'ghs_synthetisch', SELFHOSTED_ENDPOINT: endpoint } };
}

for (const [phase, heading] of [['check', 'Prüfung'], ['build', 'Bau im Workflow pocock'], ['accept', 'Abnahme']]) {
  test(`Regulärer Selfhosting-Entrypoint startet seinen Listener selbst: ${phase}`, async t => {
    const { env, work } = selfhostedJob(t, await localOrigin());
    // Nur ohne root den schon vorhandenen Test-Bypass für den UID-Wechsel verwenden.
    const r = await run({ ...env, PHASE: phase, ...(!isRoot ? { OPENAI_WORKER_TEST_MODE: '1' } : {}) });
    assert.equal(r.code, 0, r.out);
    assert.ok(readFileSync(join(work, 'openai-auftrag.md'), 'utf8').includes(`Anweisung für diesen Lauf: ${heading}`));
    const result = JSON.parse(readFileSync(join(work, 'openai-result.json'), 'utf8'));
    assert.equal(result.turns, 3);
    assert.equal(result.reportedModel, MODEL_ALIAS);
    assert.match(result.resultText, new RegExp(`Simulation ${phase}:`));
    assert.match(readFileSync(join(work, 'openai.jsonl'), 'utf8'), /factory\/7/);
    assert.equal(existsSync(join(work, 'status.json')), false, 'Der Stub meldet keine echte Phasenfreigabe');
  });
}

test('Selfhosting: bei belegter Origin werden keine Daten an einen fremden Listener gesendet', async t => {
  let connections = 0;
  const occupied = createServer(s => { connections++; s.destroy(); });
  await new Promise<void>((resolve, reject) => occupied.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => occupied.close(() => resolve())));
  const { port } = occupied.address() as { port: number };
  const { env } = selfhostedJob(t, `http://127.0.0.1:${port}`);
  const r = await run({ ...env, PHASE: 'build', ...(!isRoot ? { OPENAI_WORKER_TEST_MODE: '1' } : {}) });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /EADDRINUSE/);
  assert.equal(connections, 0);
});

const probedAccess = async (t: { after: (fn: () => void) => void }, expectUidBoundary = false) => {
  const { env, work } = selfhostedJob(t, await localOrigin());
  const model = `modell-${randomUUID()}`, controller = `controller-${randomUUID()}`;
  const r = await run({ ...env, PHASE: 'accept', OPENAI_WORKER_TEST_MODE: '1',
    SELFHOSTED_MODEL_KEY: 'nicht-aus-der-umgebung', RUNPOD_API_KEY: controller }, model);
  assert.equal(r.code, 0, r.out); // Der lokale Server verlangt den stdin-Marker im Authorization-Header.
  const log = readFileSync(join(work, 'openai.jsonl'), 'utf8');
  const probe = log.trim().split('\n').map(line => JSON.parse(line)).find(e => e.type === 'tool' && e.call_id === 'probe');
  assert.equal(probe?.ok, true);
  assert.match(probe.output, /marker-getrennt/);
  assert.equal(probe.output.includes("uid-grenze-ok"), isRoot);
  if (expectUidBoundary) assert.match(probe.output, /uid-grenze-ok/);
  const artifacts = filesUnder(work).filter(f => statSync(f).size < 5_000_000).map(f => readFileSync(f, 'utf8'));
  assert.ok([r.out, ...artifacts].every(text => !text.includes(model) && !text.includes(controller)));
};

test('Selfhosting: synthetische Marker bleiben aus Vorbereitung, Werkzeugen und Artefakten', async t => {
  await probedAccess(t);
});

test('Selfhosting als root: Zugriff auf Speicher, Umgebung und fd des API-Prozesses gesperrt',
  { skip: !isRoot ? 'nur im Job-Image als root: image/zugangstrennung-pruefen.sh' : false }, async t => {
    await probedAccess(t, true);
  });
