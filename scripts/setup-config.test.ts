import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { bareRepo, ENTRYPOINT, fakeGh, git, IMAGE_BIN } from "../image/openai/testkit.ts";
import { fragmentMitSurrogat } from "./setup-config-fixtures.ts";

const base = '{"install":"echo INSTALL","preview":"echo START","checks":{"basis":"echo BASIS"}}';
const check = (checks: Record<string, string>) => JSON.stringify({ checks });

function fixture(t: TestContext, setup = base) {
  const work = mkdtempSync(join(tmpdir(), "sf-setup-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const repo = join(work, "repo"), dir = join(repo, ".factory", "setup.d");
  git(work, "init", "-q", "-b", "main", repo);
  mkdirSync(join(repo, ".factory"));
  writeFileSync(join(repo, ".factory", "setup.json"), setup);
  const add = (name: string, raw: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), raw);
  };
  const commit = () => {
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "Setup", "--allow-empty");
  };
  const runVerify = () => spawnSync(join(IMAGE_BIN, "factory-verify"), [repo], {
    env: { ...process.env, FACTORY_WORK: work, FACTORY_CPUS: "2", VITEST_MAX_WORKERS: "" }, encoding: "utf8", timeout: 15_000,
  });
  const verify = () => { commit(); return runVerify(); };
  const preview = (env?: NodeJS.ProcessEnv) => spawnSync(join(IMAGE_BIN, "..", "preview.sh"), [], {
    env: { ...process.env, PREVIEW_APP_DIR: repo, PREVIEW_STATUS_DIR: work, ...env }, encoding: "utf8", timeout: 15_000,
  });
  return { work, repo, dir, add, commit, runVerify, verify, preview };
}

const cpu = "CPUs: 2 (Quelle: FACTORY_CPUS) · VITEST_MAX_WORKERS=1 (abgeleitet) · Playwright: keine Umgebungsvariable, Repo-Config gilt\n";
const previewLog = "[preview] Installation: echo INSTALL\nINSTALL\n[preview] Start: echo START\nSTART\n";
const noChecks = '.factory/setup.json ist ungültig oder enthält keine Checks ("checks": {"name": "befehl"}). Ohne Checks gilt nichts als geprüft.\n';

test("Ohne setup.d: verify-Ausgaben einschließlich beider Nachweise und Vorschau bleiben bytegleich", (t) => {
  const f = fixture(t);
  const v = f.verify(), sha = git(f.repo, "rev-parse", "HEAD"), short = sha.slice(0, 7);
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stderr, "");
  assert.equal(v.stdout, `${cpu}▶ basis: echo BASIS\n  ✓ bestanden\n\nAlle Checks bestanden auf ${short}.\n`);
  const md = readFileSync(join(f.work, "verify.md"), "utf8");
  assert.equal(md, `**Checks auf Commit \`${short}\`**\n\n| Check | Befehl | Ergebnis |\n|---|---|---|\n| basis | \`echo BASIS\` | ✅ |\n\n**Parallelität:** CPUs 2 (Quelle: FACTORY_CPUS), \`VITEST_MAX_WORKERS=1\` (abgeleitet), Playwright: keine Umgebungsvariable, Repo-Config gilt\n`);
  const json = readFileSync(join(f.work, "verify.json"), "utf8");
  assert.match(JSON.parse(json).at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(json, JSON.stringify({ sha, ok: true, results: [{ name: "basis", cmd: "echo BASIS", exit: 0, tail: "BASIS" }],
    at: JSON.parse(json).at, parallelitaet: { cpus: 2, cpuQuelle: "FACTORY_CPUS", vitestMaxWorkers: 1, vitestQuelle: "abgeleitet", playwright: "keine Umgebungsvariable, Repo-Config gilt" } }, null, 2) + "\n");
  const p = f.preview();
  assert.deepEqual([p.status, p.stdout, p.stderr], [0, previewLog, ""]);
  assert.equal(readFileSync(join(f.work, "phase"), "utf8"), "start\n");
});

test("verify vereinigt Basis und Fragmente in Dateireihenfolge (auch numerische Check-Namen)", (t) => {
  // Nicht per JSON.stringify erzeugen: JS sortiert ganzzahlige Objektschlüssel um.
  const f = fixture(t, String.raw`{"install":"echo INSTALL","preview":"echo START","nested":{"checks":{"falsch":"false"}},"ch\u0065cks":{"9":"echo NINE","\u0032":"echo TWO","basis":"echo BASIS"}}`);
  const results = () => JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"))
    .results.map(({ name, tail }) => [name, tail]);
  const basis = f.verify();
  assert.equal(basis.status, 0, basis.stderr);
  assert.deepEqual(results(), [["9", "NINE"], ["2", "TWO"], ["basis", "BASIS"]]);
  f.add("z.json", check({ "1": "echo Z" }));
  f.add("a.json", '{"checks":{"8":"echo A", "3":"echo B", "extra":"echo EXTRA"}}');
  f.add("README.txt", "kein Fragment");
  const v = f.verify();
  assert.equal(v.status, 0, v.stderr);
  assert.deepEqual(results(), [["9", "NINE"], ["2", "TWO"], ["basis", "BASIS"], ["8", "A"], ["3", "B"], ["extra", "EXTRA"], ["1", "Z"]]);
  assert.equal(f.preview().stdout, previewLog);
});

test("Mehrzeiliger Fragmentcheck läuft unverändert und steht dekodiert im Nachweis", (t) => {
  const f = fixture(t, "{}");
  const cmd = "echo FIRST > first\necho SECOND > second";
  f.add("feature.json", check({ feature: cmd }));
  const v = f.verify();
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.equal(readFileSync(join(f.repo, "second"), "utf8"), "SECOND\n");
  assert.equal(readFileSync(join(f.repo, "first"), "utf8"), "FIRST\n");
  assert.equal(existsSync(join(f.repo, "firstnecho")), false);
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.equal(proof.ok, true);
  assert.deepEqual(proof.results, [{ name: "feature", cmd, exit: 0, tail: "" }]);
});

test("Fragmenttransport erhält Tab, Backslash und abschließende Zeilenumbrüche auch bei Fehlern", (t) => {
  const f = fixture(t, "{}");
  const name = "\tCheck\\Name\n";
  const cmd = "printf '%s' 'a\tb\\c\r' > marker\nexit \\\n7\n\n";
  f.add("feature.json", check({ [name]: cmd }));
  const v = f.verify();
  assert.equal(v.status, 1, v.stdout + v.stderr);
  assert.equal(v.stderr, "");
  assert.equal(readFileSync(join(f.repo, "marker"), "utf8"), "a\tb\\c\r");
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.equal(proof.ok, false);
  assert.deepEqual(proof.results, [{ name, cmd, exit: 7, tail: "" }]);
  const md = readFileSync(join(f.work, "verify.md"), "utf8");
  assert.ok(md.includes(String.raw`printf '%s' 'a\tb\\c\r' > marker\nexit`));
});

test("Nachweis kann zusammen größer als ein Linux-Befehlsargument sein", (t) => {
  const f = fixture(t, "{}");
  const cmd = `true # ${"a".repeat(70_000)}`;
  f.add("feature.json", check({ erster: cmd, zweiter: cmd }));
  const v = f.verify();
  assert.deepEqual([v.status, v.stderr], [0, ""]);
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.deepEqual(proof.results.map((r: { cmd: string }) => r.cmd), [cmd, cmd]);
});

for (const mitFragment of [true, false]) {
  test(`Lange Checkausgabe lässt Folgecheck und Nachweise zu (${mitFragment ? "Fragment" : "Basis"})`, (t) => {
    // Der Altpfad maskiert Backslashes per TSV; dort dasselbe Ergebnis ohne Escape erzeugen.
    const lang = mitFragment ? String.raw`head -c 140000 /dev/zero | tr '\000' x` : "head -c 140000 /dev/zero | tr -c x x";
    const checks = { "lange-ausgabe": `${lang}; echo OK > erster`, danach: "echo OK > zweiter" };
    const f = fixture(t, mitFragment ? "{}" : check(checks));
    if (mitFragment) f.add("feature.json", check(checks));
    const v = f.verify();
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.equal(v.stderr, "");
    for (const marker of ["erster", "zweiter"]) assert.equal(readFileSync(join(f.repo, marker), "utf8"), "OK\n");
    const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
    const hinweis = "(gekürzt)\n";
    const tail = hinweis + "x".repeat(65_536 - Buffer.byteLength(hinweis));
    assert.equal(proof.ok, true);
    assert.deepEqual(proof.results, [
      { name: "lange-ausgabe", cmd: checks["lange-ausgabe"], exit: 0, tail },
      { name: "danach", cmd: checks.danach, exit: 0, tail: "" },
    ]);
    const md = readFileSync(join(f.work, "verify.md"), "utf8");
    for (const name of Object.keys(checks)) assert.match(md, new RegExp(`\\| ${name} \\| .+ \\| ✅ \\|`));
  });
}

test("Kurze Checkausgabe bleibt im Nachweis und bei einem Fehler unverändert", (t) => {
  const cmd = "echo erste; echo zweite; echo; exit 7";
  const f = fixture(t, check({ kurz: cmd }));
  const v = f.verify();
  assert.equal(v.status, 1, v.stderr);
  assert.ok(v.stdout.includes("  ✗ fehlgeschlagen (Exit 7)\nerste\nzweite\n"));
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.deepEqual(proof.results, [{ name: "kurz", cmd, exit: 7, tail: "erste\nzweite" }]);
});

test("Viele Basischecks und ein langer Basisname passen ohne argv-Limit in den Nachweis", (t) => {
  const name = "n".repeat(140_000);
  const checks = { [name]: "true", ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`check-${i}`, "head -c 2000 /dev/zero | tr -c x x"])) };
  const f = fixture(t, check(checks));
  const v = f.verify();
  assert.deepEqual([v.status, v.stderr], [0, ""]);
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.deepEqual(proof.results.map((r: { name: string }) => r.name), Object.keys(checks));
  assert.equal(proof.results.at(-1).tail, "x".repeat(2000));
});

test("Nicht-UTF-8-Checkausgabe steht mit Ersatzzeichen im JSON-Nachweis", (t) => {
  const cmd = String.raw`printf 'vor\377nach\n'`;
  const f = fixture(t, "{}");
  f.add("feature.json", check({ bytes: cmd }));
  const v = f.verify();
  assert.deepEqual([v.status, v.stderr], [0, ""]);
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.deepEqual(proof.results, [{ name: "bytes", cmd, exit: 0, tail: "vor\uFFFDnach" }]);
});

function rejected(f: ReturnType<typeof fixture>, diagnostic: RegExp) {
  const v = f.verify();
  assert.equal(v.status, 2, v.stdout + v.stderr);
  assert.match(v.stderr, diagnostic);
  assert.equal(v.stdout, "");
  assert.equal(existsSync(join(f.work, "verify.json")), false);
  const p = f.preview();
  assert.notEqual(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stderr, diagnostic);
  assert.equal(p.stdout, "");
}

test("Doppelname zwischen Basis und Fragment nennt Check und beide Dateien", (t) => {
  const f = fixture(t);
  f.add("a.json", check({ basis: "false" }));
  rejected(f, /"basis".*\.factory\/setup\.json.*\.factory\/setup\.d\/a\.json/);
});

test("Doppelname zwischen zwei Fragmenten nennt Check und beide Dateien", (t) => {
  const f = fixture(t);
  f.add("z.json", check({ doppelt: "false" }));
  f.add("a.json", check({ doppelt: "true" }));
  rejected(f, /"doppelt".*a\.json.*z\.json/);
});

for (const [name, raw] of [["ungültiges JSON", "{kaputt"], ["leeres Fragment", " \n"], ["ungültige Form", '{"checks":{"leer":""}}']]) {
  test(`${name} nennt die Datei und bricht vor Ausführung ab`, (t) => {
    const f = fixture(t);
    f.add("kaputt.json", raw);
    rejected(f, /\.factory\/setup\.d\/kaputt\.json/);
  });
}

function jqAttrappe(f: ReturnType<typeof fixture>, zweig: string) {
  const bin = join(f.work, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "jq"), `#!/bin/bash\n${zweig}\nPATH="$TEST_REAL_PATH" exec jq "$@"\n`, { mode: 0o755 });
  // Auch die Login-Shell für Install/Start erreicht nie das echte npm.
  writeFileSync(join(bin, "npm"), "#!/bin/bash\necho UNERWARTETER_NPM_AUFRUF\nexit 1\n", { mode: 0o755 });
  const bashEnv = join(f.work, "bash-env");
  writeFileSync(bashEnv, 'export PATH="$TEST_BIN:$PATH"\n');
  return { PATH: `${bin}:${process.env.PATH}`, TEST_BIN: bin, TEST_REAL_PATH: process.env.PATH, BASH_ENV: bashEnv };
}

test("Surrogat im Fragment stoppt verify und Vorschau vor jedem Befehl", async (t) => {
  const f = fixture(t);
  f.add("bad.json", fragmentMitSurrogat);
  f.commit();
  const env = jqAttrappe(f, "");
  for (const [name, run] of [["verify", f.runVerify], ["preview", () => f.preview(env)]] as const) {
    await t.test(name, () => {
      const r = run();
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /setup\.d\/bad\.json.*Surrogat/);
      assert.doesNotMatch(r.stderr, /FREMDER-INHALT/);
      assert.equal(r.stdout, "");
      for (const file of ["verify.json", "verify.md", "phase"]) assert.equal(existsSync(join(f.work, file)), false);
    });
  }
});

for (const raw of [
  String.raw`{"checks":{"\udc00":"echo CHECK"}}`,
  String.raw`{"checks":{},"meta":[{"\ud800":"überschrieben"}],"meta":null}`,
  String.raw`{"checks":{},"meta":[{"name":"\udc00"}]}`,
]) {
  test(`Isoliertes Surrogat in Schlüssel oder Metadaten: ${raw}`, (t) => {
    const f = fixture(t);
    f.add("bad.json", raw);
    rejected(f, /bad\.json.*Surrogat/);
  });
}

test("Nullzeichen im Check würden beim Übergang zu Bash verloren gehen", (t) => {
  const f = fixture(t);
  f.add("bad.json", check({ feature: "echo \0FEATURE" }));
  rejected(f, /bad\.json.*Nullzeichen/);
});

test("Nullzeichen in einem Basischeck werden bei Verwendung von Fragmenten abgelehnt", (t) => {
  const f = fixture(t, check({ "basis\0": "echo BASIS" }));
  f.add("feature.json", check({ feature: "echo FEATURE" }));
  rejected(f, /setup\.json.*Nullzeichen/);
});

test("Ein für Bash zu langer Fragmentcheck wird vor allen Befehlen abgelehnt", (t) => {
  const f = fixture(t);
  f.add("bad.json", check({ feature: `echo ${"ü".repeat(64 * 1024)}` }));
  rejected(f, /bad\.json.*zu lang/);
});

test("Surrogatpaar und wörtlicher Backslash bleiben gültig", (t) => {
  const f = fixture(t);
  f.add("emoji.json", String.raw`{"checks":{"\ud83d\ude00":"echo EMOJI"},"meta":"\\ud800"}`);
  const r = f.verify();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /😀: echo EMOJI/);
});

test("jq-Gegenprobe verwirft nicht lesbares Fragment auch außerhalb von checks", (t) => {
  const f = fixture(t);
  f.add("tief.json", `{"checks":{},"meta":${"[".repeat(20_000)}null${"]".repeat(20_000)}}`);
  rejected(f, /tief\.json.*jq/);
});

test("jq-Gegenprobe prüft die tatsächliche Merge-Ausgabe vor der Weitergabe", (t) => {
  const f = fixture(t);
  f.add("feature.json", check({ feature: "echo FEATURE" }));
  const env = jqAttrappe(f, `input=$(cat)
if [[ "$input" == *'"basis"'* && "$input" == *'"feature"'* ]]; then
  echo FREMDER-INHALT >&2
  exit 4
fi
PATH="$TEST_REAL_PATH" exec jq "$@" <<<"$input"`);
  const r = f.preview(env);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /feature\.json.*jq/);
  assert.doesNotMatch(r.stderr, /FREMDER-INHALT/);
  assert.equal(r.stdout, "");
  assert.equal(existsSync(join(f.work, "phase")), false);
});

for (const [label, filter] of [["Opt-out", 'has("preview")'], ["Installation", ".install // empty"], ["Start", ".preview // empty"]]) {
  test(`Vorschau bricht bei jq-Fehler beim Lesen ab: ${label}`, (t) => {
    const f = fixture(t);
    f.add("feature.json", check({}));
    const env = jqAttrappe(f, `if [[ "$1" == -r && "$2" == *'${filter}'* ]]; then exit 4; fi`);
    const r = f.preview(env);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /\[preview\].*jq/);
    assert.equal(r.stdout, "");
    assert.equal(existsSync(join(f.work, "phase")), false);
  });
}

test("Nicht lesbares Fragment nennt die Datei (kein Folgen von Links)", (t) => {
  const f = fixture(t);
  mkdirSync(f.dir, { recursive: true });
  symlinkSync("fehlt", join(f.dir, "link.json"));
  rejected(f, /\.factory\/setup\.d\/link\.json/);
});

test("Standardaufruf nennt Fragment ohne Leserecht statt nur den Git-Status", { skip: process.getuid?.() === 0 }, (t) => {
  const f = fixture(t);
  f.add("bad.json", check({ feature: "echo FEATURE" }));
  f.commit();
  const datei = join(f.dir, "bad.json");
  chmodSync(datei, 0o000);
  assert.equal(spawnSync("test", ["-r", datei]).status, 1);
  const v = f.runVerify();
  assert.equal(v.status, 2, v.stdout + v.stderr);
  assert.match(v.stderr, /\.factory\/setup\.d\/bad\.json.*nicht lesbar/);
  assert.equal(v.stdout, "");
  assert.equal(existsSync(join(f.work, "verify.json")), false);
});

test("Gültiges Fragment hebt das Clean-Tree-Prüftor nicht auf", (t) => {
  const f = fixture(t);
  f.add("feature.json", check({ feature: "echo FEATURE" }));
  f.commit();
  f.add("feature.json", check({ feature: "echo UNCOMMITTED" }));
  const v = f.runVerify();
  assert.deepEqual([v.status, v.stdout, v.stderr], [2, "", "Es gibt uncommittete Änderungen. Erst committen und pushen, dann prüfen.\n"]);
  assert.equal(existsSync(join(f.work, "verify.json")), false);
});

for (const key of ["install", "preview"]) {
  test(`${key} im Fragment ist verboten, auch als null`, (t) => {
    const f = fixture(t);
    f.add("verboten.json", JSON.stringify({ checks: {}, [key]: null }));
    rejected(f, new RegExp(`verboten\\.json.*${key}`));
  });
}

test("Leere Gesamtmenge blockiert nur verify, auch bei vorhandenen Fragmenten", (t) => {
  const f = fixture(t, '{"install":"echo INSTALL","preview":"echo START"}');
  for (const withFragment of [false, true]) {
    if (withFragment) f.add("leer.json", check({}));
    const v = f.verify(), p = f.preview();
    assert.deepEqual([v.status, v.stdout, v.stderr], [2, "", noChecks]);
    assert.deepEqual([p.status, p.stdout, p.stderr], [0, previewLog, ""]);
  }
});

for (const [fall, fragment, diagnose] of [
  ["Installation ohne Fragmente bleibt bytegleich", undefined, null],
  ["Installation mit leerer Checkmenge", check({}), null],
  ["Ungültiges JSON im Fragment stoppt Installation", "{kaputt", /a\.json/],
  ["Surrogat im Fragment stoppt Installation", fragmentMitSurrogat, /a\.json.*Surrogat/],
] as const) {
  test(`Entrypoint: ${fall}`, { skip: process.getuid?.() === 0 }, (t) => {
    const work = mkdtempSync(join(tmpdir(), "sf-setup-install-"));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    chmodSync(work, 0o700);
    const files = { ".factory/setup.json": '{"install":"echo INSTALL"}' };
    if (fragment !== undefined) files[".factory/setup.d/a.json"] = fragment;
    const gh = fakeGh(work, bareRepo(work, files));
    const r = spawnSync("bash", [ENTRYPOINT], { encoding: "utf8", timeout: 15_000, env: {
      PATH: `${gh.bin}:${process.env.PATH}`, HOME: work, FACTORY_WORK: work,
      REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", PROVIDER: "openai", FACTORY_STAGE: "prepare",
    } });
    if (diagnose) {
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.equal(r.stdout, "[factory] Klone a/b\n");
      assert.match(r.stderr, diagnose);
      assert.doesNotMatch(r.stderr, /FREMDER-INHALT/);
      assert.equal(existsSync(join(work, "setup.log")), false);
    } else {
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, "[factory] Klone a/b\n[factory] Setup: echo INSTALL\n", ""]);
      assert.equal(readFileSync(join(work, "setup.log"), "utf8"), "INSTALL\n");
    }
  });
}
