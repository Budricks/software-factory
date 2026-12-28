import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { bareRepo, ENTRYPOINT, fakeGh, git, IMAGE_BIN } from "../image/openai/testkit.ts";
import { fragmentMitSurrogat } from "./setup-config-fixtures.ts";
import { mergeSetup, verifyVorgaben } from "../image/setup-config.mjs";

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
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), raw);
  };
  const commit = () => {
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "Setup", "--allow-empty");
  };
  const runVerify = (env?: NodeJS.ProcessEnv) => spawnSync(join(IMAGE_BIN, "factory-verify"), [repo], {
    // Der Nachweis gehört zum Testrepo, nicht zum Basisstand des äußeren Factory-Laufs.
    env: { ...process.env, FACTORY_BASE_BRANCH: undefined, FACTORY_BASE_SHA: undefined,
      FACTORY_WORK: work, FACTORY_CPUS: "2", VITEST_MAX_WORKERS: "", ...env },
    encoding: "utf8", timeout: 15_000,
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

function pruefeAltpfadBytegleich(t: TestContext, setup: string) {
  const f = fixture(t, setup);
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
}

for (const mitFragment of [false, true]) {
  test(`Merge #163/#165: Verify protokolliert die Stapelbasis (${mitFragment ? "setup.d" : "Altpfad"})`, (t) => {
    const f = fixture(t);
    if (mitFragment) f.add("feature.json", check({ feature: "echo FEATURE" }));
    f.commit();
    // Der äußere Entrypoint setzt Basiswerte, die nicht zum lokalen Testrepo gehören.
    const umgebung = { FACTORY_BASE_BRANCH: "main", FACTORY_BASE_SHA: "b".repeat(40) };
    for (const [name, value] of Object.entries(umgebung)) {
      const vorher = process.env[name];
      t.after(() => {
        if (vorher === undefined) delete process.env[name];
        else process.env[name] = vorher;
      });
      process.env[name] = value;
    }
    const standard = f.runVerify();
    assert.equal(standard.status, 0, standard.stderr);
    const md = readFileSync(join(f.work, "verify.md"), "utf8");
    assert.doesNotMatch(md, /\*\*Basiszweig:\*\*/, "Äußere Basiswerte dürfen nicht im lokalen Nachweis stehen");
    const nachweis = () => {
      const { at, ...rest } = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
      return rest;
    };
    const vorher = nachweis();
    assert.deepEqual(vorher.results.map(({ name, tail }) => [name, tail]),
      mitFragment ? [["basis", "BASIS"], ["feature", "FEATURE"]] : [["basis", "BASIS"]]);

    const sha = "a".repeat(40);
    const stapel = f.runVerify({ FACTORY_BASE_BRANCH: "factory/1", FACTORY_BASE_SHA: sha });
    assert.equal(stapel.status, 0, stapel.stderr);
    const mitBasis = readFileSync(join(f.work, "verify.md"), "utf8");
    const basisZeile = `\n**Basiszweig:** \`factory/1\` · **Basis-SHA:** \`${sha}\`\n`;
    assert.ok(mitBasis.includes(basisZeile), "Stapelbasis fehlt im Markdown-Nachweis");
    assert.equal(mitBasis.replace(basisZeile, ""), md);
    assert.deepEqual(nachweis(), vorher);
  });
}

test("Ohne setup.d: Verify-Ausgaben einschließlich beider Nachweise und Vorschau bleiben bytegleich", (t) => {
  pruefeAltpfadBytegleich(t, base);
});

test("Ohne setup.d mit UTF-8-BOM: Ausgaben und Nachweise bleiben bytegleich", (t) => {
  pruefeAltpfadBytegleich(t, `\uFEFF${base}`);
});

test("Verify-Vorgaben stimmen mit dem unveränderten TSV-Altpfad einschließlich Escapes überein", (t) => {
  const f = fixture(t, check({ "mit\tTab\\und\nZeile": "true # \\\\ und\nKommentar" }));
  const v = f.verify();
  assert.equal(v.status, 0, v.stderr);
  const { results } = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.deepEqual([...verifyVorgaben(f.repo)], results.map(({ name, cmd }) => [name, cmd]));
  assert.match(results[0].name, /\\tTab/);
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
  f.add("README.md", "kein Fragment");
  f.add(".gitkeep", "");
  const v = f.verify();
  assert.equal(v.status, 0, v.stderr);
  assert.deepEqual(results(), [["9", "NINE"], ["2", "TWO"], ["basis", "BASIS"], ["8", "A"], ["3", "B"], ["extra", "EXTRA"], ["1", "Z"]]);
  assert.equal(f.preview().stdout, previewLog);
});

test("Fehlerhafte Basis-Pflichtchecks stoppen Verify statt einen grünen Teilnachweis zu schreiben", (t) => {
  for (const [mitFragment, praefix] of [[true, ""], [false, ""], [false, "\uFEFF"]] as const) {
    const f = fixture(t);
    if (mitFragment) f.add("feature.json", check({ feature: "touch feature-marker" }));
    for (const command of [null, true, false, 42, [], {}, "", " \t\n"]) {
      writeFileSync(join(f.repo, ".factory/setup.json"), praefix + JSON.stringify({ checks: { gut: "touch basis-marker", defekt: command } }));
      const v = f.verify();
      assert.equal(v.status, 2, `${JSON.stringify(command)}: ${v.stdout}${v.stderr}`);
      assert.match(v.stderr, /setup\.json.*defekt/);
      assert.equal(existsSync(join(f.work, "verify.json")), false);
      for (const marker of ["basis-marker", "feature-marker"]) assert.equal(existsSync(join(f.repo, marker)), false);
    }
  }
});

test("Zufallsprobe: Setup-Grenze weist Fremdtypen in Basis und Fragment zurück", (t) => {
  const f = fixture(t);
  const basis = join(f.repo, ".factory/setup.json");
  const fremd = [null, false, true, Buffer.from("true"), [], {}, 0, -1, "", " \t\n"];
  let seed = 162;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 16;
  for (const wert of [...fremd, ...Array.from({ length: 24 }, () => fremd[next() % fremd.length])]) {
    for (const inBasis of [true, false]) {
      const name = inBasis ? "setup.json" : "feature.json";
      const gut = check({ gut: "true" });
      const schlecht = JSON.stringify(next() % 2 ? { checks: { defekt: wert } } : { checks: { " \t": "true", defekt: wert } });
      writeFileSync(basis, inBasis ? schlecht : gut);
      f.add("feature.json", inBasis ? gut : schlecht);
      assert.throws(() => mergeSetup(f.repo), new RegExp(`${name}.*Check`));
    }
  }
  for (const checks of ["kein Objekt", [], null, false, -1]) {
    writeFileSync(basis, JSON.stringify({ checks }));
    assert.throws(() => mergeSetup(f.repo), /setup\.json.*checks/);
  }
});

test("Setup-Leseausnahmen ohne Fehlercode nennen nur die betroffene Datei", (t) => {
  const f = fixture(t);
  f.add("feature.json", check({ feature: "true" }));
  const open = fs.openSync;
  try {
    for (const fehler of [new RangeError("FREMDER-INHALT"), null]) {
      fs.openSync = (...args: Parameters<typeof open>) => {
        if (args[0] === join(f.dir, "feature.json")) throw fehler;
        return open(...args);
      };
      syncBuiltinESMExports();
      assert.throws(() => mergeSetup(f.repo), { message: /^"\.factory\/setup\.d\/feature\.json": Datei nicht lesbar/ });
    }
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
  }
  assert.equal(JSON.parse(mergeSetup(f.repo)).checks.feature, "true");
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

test("Checkausgabe an der 64-KiB-Grenze bleibt unverändert; ein Byte mehr wird gekürzt", (t) => {
  const f = fixture(t, "{}");
  const cmd = (bytes: number) => `head -c ${bytes} /dev/zero | tr -c x x`;
  f.add("feature.json", check({ grenze: cmd(65_536), darueber: cmd(65_537) }));
  const v = f.verify();
  assert.deepEqual([v.status, v.stderr], [0, ""]);
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  const hinweis = "(gekürzt)\n";
  assert.deepEqual(proof.results, [
    { name: "grenze", cmd: cmd(65_536), exit: 0, tail: "x".repeat(65_536) },
    { name: "darueber", cmd: cmd(65_537), exit: 0, tail: hinweis + "x".repeat(65_536 - Buffer.byteLength(hinweis)) },
  ]);
});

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
  assert.equal(p.status, 2, p.stdout + p.stderr);
  assert.match(p.stderr, diagnostic);
  assert.equal(p.stdout, "");
}

function verlinkeSetup(repo: string, datei: string) {
  renameSync(join(repo, datei), join(repo, "setup-ziel"));
  symlinkSync(datei === ".factory" ? "setup-ziel" : "../setup-ziel", join(repo, datei));
}

for (const [datei, diagnose] of [[".factory", /"\.factory".*Symlink/], [".factory/setup.json", /"\.factory\/setup\.json".*Symlink/]] as const) {
  test(`Setup-Symlink ${datei} stoppt Verify und Vorschau ohne Fragmente`, (t) => {
    const f = fixture(t);
    verlinkeSetup(f.repo, datei);
    rejected(f, diagnose);
  });
  test(`Setup-Symlink ${datei} stoppt Installation`, { skip: process.getuid?.() === 0 }, (t) => {
    const work = mkdtempSync(join(tmpdir(), "sf-setup-link-"));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const bare = bareRepo(work, { ".factory/setup.json": base });
    const src = join(work, "src");
    verlinkeSetup(src, datei);
    git(src, "add", "-A");
    git(src, "commit", "-qm", "Setup-Link");
    git(src, "push", bare, "main");
    const gh = fakeGh(work, bare);
    const r = spawnSync("bash", [ENTRYPOINT], { encoding: "utf8", timeout: 15_000, env: {
      PATH: `${gh.bin}:${process.env.PATH}`, HOME: work, FACTORY_WORK: work,
      REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", PROVIDER: "openai", FACTORY_STAGE: "prepare",
    } });
    const basisSha = git(src, "rev-parse", "refs/heads/main");
    assert.deepEqual([r.status, r.stdout], [2, `[factory] Klone a/b\n[factory] Basiszweig: main · Basis-SHA: ${basisSha}\n`]);
    assert.match(r.stderr, diagnose);
    assert.ok(!existsSync(join(work, "setup.log")));
  });
}

for (const [raw, diagnose] of [
  [String.raw`{"checks":{"a":"false","\u0061":"true"}}`, /Doppelter Check "a"/],
  [String.raw`{"checks":{"a":"false"},"ch\u0065cks":{"b":"true"}}`, /Doppelter Schlüssel "checks"/],
] as const) {
  test(`Doppelte Schlüssel in einer Datei: ${diagnose.source}`, (t) => {
    for (const inBasis of [false, true]) {
      const f = fixture(t, inBasis ? raw : base);
      f.add("feature.json", inBasis ? check({ extra: "true" }) : raw);
      rejected(f, new RegExp(`${inBasis ? "setup\\.json" : "feature\\.json"}.*${diagnose.source}`));
    }
  });
}

test("Lader-CLI über einen Symlink-Pfad liefert das vollständige Setup", (t) => {
  const f = fixture(t);
  f.add("feature.json", check({ extra: "true" }));
  const link = join(f.work, "lader.mjs");
  symlinkSync(join(IMAGE_BIN, "..", "setup-config.mjs"), link);
  const r = spawnSync(process.execPath, [link], { cwd: f.repo, encoding: "utf8" });
  assert.deepEqual([r.status, r.stderr], [0, ""]);
  assert.ok(r.stdout, "Lader darf nicht ohne Ausgabe erfolgreich enden");
  assert.deepEqual(JSON.parse(r.stdout).checks, { basis: "echo BASIS", extra: "true" });
});

test("Unerwartete Endungen und Unterordner werden mit Pfad abgelehnt", (t) => {
  for (const name of ["x.JSON", "x.jsonc", "x.json.bak", "unterordner", "ordner.json"]) {
    const f = fixture(t);
    if (name.includes("ordner")) f.add(`${name}/.gitkeep`, "");
    else f.add(name, check({ extra: "true" }));
    rejected(f, /setup\.d\/(?:x\.(?:JSON|jsonc|json\.bak)|unterordner|ordner\.json)/);
  }
});

test("64 Fragmente sind erlaubt, das 65. scheitert vor jedem Check", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 64; i++) f.add(`${i}.json`, check({}));
  const v = f.verify();
  assert.equal(v.status, 0, v.stderr);
  rmSync(join(f.work, "verify.json"));
  f.add("z.json", check({}));
  rejected(f, /setup\.d.*höchstens 64/);
});

test("Ein an der Tail-Grenze geteiltes Multibyte-Zeichen ergibt Ersatzzeichen", (t) => {
  const f = fixture(t, "{}");
  // Hinter dem é genau so viele Bytes lassen, dass nur sein letztes Byte in den Tail passt.
  f.add("grenze.json", check({ grenze: String.raw`printf 'Langer Vorspann: é'; head -c 65524 /dev/zero | tr '\000' x` }));
  const v = f.verify();
  assert.deepEqual([v.status, v.stderr], [0, ""]);
  const { tail } = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8")).results[0];
  assert.equal(tail, "(gekürzt)\n\uFFFD" + "x".repeat(65524));
});

test("Verify weist fehlende Ergebniszeilen vor dem Nachweis zurück", (t) => {
  const f = fixture(t, check({ erster: "true", zweiter: "echo OK > zweiter" }));
  f.commit();
  const r = f.runVerify(jqAttrappe(f, `if [[ "$1" == '-cn' && "$(cat "$4")" == erster ]]; then exit 0; fi`));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /Ergebnisse.*2 Checks/);
  assert.ok(existsSync(join(f.repo, "zweiter")));
  for (const name of ["verify.json", "verify.md"]) assert.ok(!existsSync(join(f.work, name)));
});

test("Verify veröffentlicht keinen Nachweis über der Gesamtgrenze, wenn die Kürzung nicht ausreicht", (t) => {
  const f = fixture(t, check({ basis: "true" }));
  f.commit();
  // Erzwingt Übergröße der serialisierten Datei auch nach der Kürzung,
  // ohne zig MiB an Check-Namen als Eingabe zu benötigen. JSON bleibt gültig.
  const v = f.runVerify(jqAttrappe(f, `if [[ "$1" == '-s' || "$1" == '-cs' ]]; then
  PATH="$TEST_REAL_PATH" jq "$@" || exit $?
  printf '%33554432s' ''
  exit 0
fi`));
  assert.equal(v.status, 2, v.stdout + v.stderr);
  assert.match(v.stderr, /selbst ohne Ausgabe-Enden 32 MiB/);
  for (const name of ["verify.json", "verify.md"]) assert.ok(!existsSync(join(f.work, name)));
});

test("Verify entfernt bei Exit 2 den alten grünen Nachweis derselben SHA", (t) => {
  const f = fixture(t);
  const v = f.verify();
  assert.equal(v.status, 0, v.stderr);
  assert.equal(JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8")).sha, git(f.repo, "rev-parse", "HEAD"));
  const env = jqAttrappe(f, "");
  writeFileSync(join(env.TEST_BIN, "mktemp"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  const r = f.runVerify(env);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  for (const name of ["verify.json", "verify.md"]) assert.ok(!existsSync(join(f.work, name)), name);
});

test("Verify erzeugt bei 32 MiB plus einem Byte einen neuen Nachweis statt der Ersatzdatei", (t) => {
  const f = fixture(t, check({ basis: "echo AKTUELL" }));
  f.commit();
  // Simuliere einen alten Entwurf und fülle die Ergebnisdatei exakt bis zur ersten Übergröße.
  const v = f.runVerify(jqAttrappe(f, `if [[ "$1" == '-cn' ]]; then
  printf '%s\\n' '{"ok":true,"results":[]}' > "\${4%/*}/verify.json" || exit 90
  row=$(PATH="$TEST_REAL_PATH" jq "$@") || exit 91
  LC_ALL=C; printf '%s%*s\\n' "$row" "$((33554433 - \${#row} - 1))" ''
  exit 0
fi`));
  assert.equal(v.status, 0, v.stdout + v.stderr);
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.equal(proof.ok, true);
  assert.equal(proof.sha, git(f.repo, "rev-parse", "HEAD"));
  assert.match(proof.ausgabeHinweis, /gekürzt/);
  assert.deepEqual(proof.results, [{ name: "basis", cmd: "echo AKTUELL", exit: 0, tail: "" }]);
});

test("Doppelname zwischen Dateien behält alle Befehle in Reihenfolge und verdrängt keine echten Namen", (t) => {
  const reserviert = ".factory/setup.d/a.json: basis";
  const f = fixture(t, check({ basis: "echo BASIS", [reserviert]: "echo RESERVIERT" }));
  f.add("z.json", check({ basis: "echo Z; exit 7" }));
  f.add("a.json", check({ basis: "echo A" }));
  const erwartet = [
    [".factory/setup.json: basis", "echo BASIS", 0, "BASIS"],
    [reserviert, "echo RESERVIERT", 0, "RESERVIERT"],
    [`${reserviert} #2`, "echo A", 0, "A"],
    [".factory/setup.d/z.json: basis", "echo Z; exit 7", 7, "Z"],
  ];
  assert.deepEqual(Object.entries(JSON.parse(mergeSetup(f.repo)!).checks), erwartet.map(([name, cmd]) => [name, cmd]));
  const v = f.verify();
  assert.equal(v.status, 1, v.stdout + v.stderr);
  const proof = JSON.parse(readFileSync(join(f.work, "verify.json"), "utf8"));
  assert.equal(proof.ok, false);
  assert.deepEqual(proof.results.map(({ name, cmd, exit, tail }) => [name, cmd, exit, tail]), erwartet);
});

test("Doppelname zwischen zwei Fragmenten blockiert die Entrypoint-Vorbereitung nicht", { skip: process.getuid?.() === 0 }, (t) => {
  const f = fixture(t);
  const bare = bareRepo(f.work, {
    ".factory/setup.json": base,
    ".factory/setup.d/a.json": check({ test: "echo A" }),
    ".factory/setup.d/b.json": check({ test: "echo B" }),
  });
  const gh = fakeGh(f.work, bare);
  // Der Entrypoint klont selbst; unser Fixture-Repo liegt deshalb in einem anderen Verzeichnis.
  const work = join(f.work, "prepare");
  mkdirSync(work);
  const r = spawnSync("bash", [ENTRYPOINT], { encoding: "utf8", timeout: 15_000, env: {
    PATH: `${gh.bin}:${process.env.PATH}`, HOME: work, FACTORY_WORK: work,
    REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", PROVIDER: "openai", FACTORY_STAGE: "prepare",
  } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(work, "setup.log"), "utf8"), "INSTALL\n");
  assert.equal(readFileSync(join(work, "default-branch"), "utf8"), "main\n");
});

test("Bun run lädt den Setup-Import des Runners und setzt Fragmente zusammen", (t) => {
  const f = fixture(t);
  f.add("a.json", check({ basis: "echo A" }));
  const smoke = fileURLToPath(new URL("./setup-config-bun.ts", import.meta.url));
  const r = spawnSync("bun", ["run", smoke, f.repo], { encoding: "utf8", timeout: 15_000 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return t.skip("Bun nicht installiert; separat mit Bun ausführen");
  assert.equal(r.status, 0, r.stderr || r.error?.message);
  const checks = { ".factory/setup.json: basis": "echo BASIS", ".factory/setup.d/a.json: basis": "echo A" };
  assert.deepEqual(JSON.parse(r.stdout), {
    setup: { install: "echo INSTALL", preview: "echo START", checks }, vorgaben: Object.entries(checks),
  });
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
    const basisSha = git(join(work, "src"), "rev-parse", "refs/heads/main");
    const startLog = `[factory] Klone a/b\n[factory] Basiszweig: main · Basis-SHA: ${basisSha}\n`;
    const r = spawnSync("bash", [ENTRYPOINT], { encoding: "utf8", timeout: 15_000, env: {
      PATH: `${gh.bin}:${process.env.PATH}`, HOME: work, FACTORY_WORK: work,
      REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", PROVIDER: "openai", FACTORY_STAGE: "prepare",
    } });
    if (diagnose) {
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.equal(r.stdout, startLog);
      assert.match(r.stderr, diagnose);
      assert.doesNotMatch(r.stderr, /FREMDER-INHALT/);
      assert.equal(existsSync(join(work, "setup.log")), false);
    } else {
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, `${startLog}[factory] Setup: echo INSTALL\n`, ""]);
      assert.equal(readFileSync(join(work, "setup.log"), "utf8"), "INSTALL\n");
    }
  });
}
