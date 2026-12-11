// Worker-Tests für den Prüflauf von Nachweis 3 (#71): Läufer-Prüftore gegen den PR-#31-Stand 8c8ad1b.
// Kein Docker, kein gh, kein Netz. Die Fälle laufen gegen den Stand aus git (eigenes Temp-Verzeichnis).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMIT, FAELLE, KANDIDAT_DIGEST, pruefeLaeufer, type Fall } from "./laeufer-pruefung.ts";

const REPO = join(import.meta.dirname, "..");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const commitDa = spawnSync("git", ["cat-file", "-e", `${COMMIT}^{commit}`], { cwd: REPO }).status === 0;
const ohneCommit = commitDa ? false : `Commit ${COMMIT} ist in diesem Klon nicht vorhanden (git fetch origin ${COMMIT})`;

function tempRepo(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-laeufer-pruefung-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  return dir;
}
const commitAll = (dir: string) => {
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "stand", "--allow-empty");
  return git(dir, "rev-parse", "HEAD");
};

/** Kopie des 8c8ad1b-Stands als eigenes Repo, mit einer gezielten Änderung am Läufer (ein Prüftor lässt durch). */
function mutierterStand(t: { after: (fn: () => void) => void }, ersetzen: [string, string][]): { repo: string; sha: string } {
  const repo = tempRepo(t);
  execFileSync("bash", ["-c", `git -C "$1" archive ${COMMIT} | tar -x -C "$2"`, "_", REPO, repo]);
  const datei = join(repo, "runner", "main.ts");
  let text = readFileSync(datei, "utf8");
  for (const [alt, neu] of ersetzen) {
    assert.ok(text.includes(alt), `Mutation nicht anwendbar: ${alt}`);
    text = text.replace(alt, neu);
  }
  writeFileSync(datei, text);
  return { repo, sha: commitAll(repo) };
}

/** Minimaler Stand mit eigenem Testgerüst und kleiner Pflichtsuite image/openai/, um Abbruch, Skip und fehlende Fälle
 * ohne 8c8ad1b zu prüfen. `suite` ersetzt den Inhalt der Testdateien (null = Datei fehlt). */
function kleinerStand(t: { after: (fn: () => void) => void }, suite: Record<string, string | null> = {}): { repo: string; sha: string } {
  const repo = tempRepo(t);
  mkdirSync(join(repo, "runner"));
  writeFileSync(join(repo, "runner", "main.test.ts"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n');
  mkdirSync(join(repo, "image", "openai"), { recursive: true });
  const dateien: Record<string, string | null> = {
    "nachbau-e2e.test.ts": suiteTest("e2e"), "phasen.test.ts": suiteTest("phase a") + suiteTest("phase b"), ...suite };
  for (const [name, inhalt] of Object.entries(dateien)) if (inhalt !== null) {
    writeFileSync(join(repo, "image", "openai", name), `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${inhalt}`);
  }
  return { repo, sha: commitAll(repo) };
}
function suiteTest(name: string, body = "assert.ok(true);", opts = ""): string {
  return `test(${JSON.stringify(name)}, ${opts ? opts + ", " : ""}() => { ${body} });\n`;
}
const kleineFaelle: Fall[] = [
  { name: "V positiv", tor: "Verify-SHA", art: "positiv", erwartet: "angenommen" },
  { name: "V negativ", tor: "Verify-SHA", art: "negativ", erwartet: "abgelehnt" },
  { name: "W positiv", tor: "Wiederholungssperre", art: "positiv", erwartet: "gestartet" },
  { name: "W negativ", tor: "Wiederholungssperre", art: "negativ", erwartet: "gesperrt" },
];
const gruen = (name: string) => `test(${JSON.stringify(name)}, () => { assert.ok(true); });\n`;
const alleGruen = kleineFaelle.map((f) => gruen(f.name)).join("");
const fall = (beleg: ReturnType<typeof pruefeLaeufer>, name: string) => beleg.faelle.find((f) => f.name === name)!;

test("Prüflauf über die Kommandozeile gegen 8c8ad1b: grün, Beleg mit Commit, Digest und je Fall Name/Exitcode/Ergebnis; Arbeitsbaum unverändert",
  { skip: ohneCommit }, (t) => {
    const out = mkdtempSync(join(tmpdir(), "sf-laeufer-beleg-"));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const vorher = [git(REPO, "rev-parse", "HEAD"), git(REPO, "status", "--porcelain")];
    const datei = join(out, "nachweis-3.json");
    const r = spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "laeufer-pruefung.ts"), datei],
      { encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: "" } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual([git(REPO, "rev-parse", "HEAD"), git(REPO, "status", "--porcelain")], vorher);

    const beleg = JSON.parse(readFileSync(datei, "utf8"));
    assert.equal(beleg.ergebnis, "grün");
    assert.equal(beleg.commit, "8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919");
    assert.equal(beleg.kandidat_digest, "sha256:a7d9a38934ac9dd302cfe6cff592f281a50b05d6390ea30d22db340a95788fa1");
    assert.equal(beleg.faelle.length, 8);
    for (const f of beleg.faelle) {
      assert.equal(typeof f.name, "string");
      assert.equal(f.exitcode, 0, f.name);
      assert.equal(f.ergebnis, "grün", f.name);
      assert.deepEqual([f.tests, f.bestanden, f.uebersprungen], [1, 1, 0], f.name);
    }
    for (const tor of ["Verify-SHA", "Wiederholungssperre"]) {
      assert.ok(beleg.faelle.some((f: Fall) => f.tor === tor && f.art === "positiv"), tor);
      assert.ok(beleg.faelle.some((f: Fall) => f.tor === tor && f.art === "negativ"), tor);
    }
    const neg = beleg.faelle.filter((f: Fall) => f.art === "negativ").map((f: Fall) => f.name).join("\n");
    assert.match(neg, /falscher SHA/);
    assert.match(neg, /wiederholter/);
    // Nachweis 2, Teil image/openai/ (Entscheidung A in #49): vollständig im Worker gegen denselben Commit, im selben Beleg.
    assert.equal(beleg.testreihen.length, 1);
    const [reihe] = beleg.testreihen;
    assert.equal(reihe.nachweis, 2);
    assert.equal(reihe.name, "image/openai");
    assert.deepEqual(reihe.dateien, ["nachbau-e2e.test.ts", "phasen.test.ts"]);
    assert.ok(reihe.tests >= 2, String(reihe.tests));
    assert.deepEqual([reihe.pass, reihe.fail, reihe.skipped, reihe.cancelled, reihe.todo, reihe.exit_code, reihe.ergebnis],
      [reihe.tests, 0, 0, 0, 0, 0, "grün"]);
  });

test("Pflichtsuite image/openai/ im kleinen Stand: alle Testdateien laufen, Zählung je Suite, grün", (t) => {
  const { repo, sha } = kleinerStand(t, { "extra.test.ts": suiteTest("extra") });
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: kleineFaelle, faelleCode: alleGruen });
  assert.deepEqual(beleg.gruende, []);
  assert.equal(beleg.ergebnis, "grün");
  const [reihe] = beleg.testreihen;
  assert.deepEqual(reihe.dateien, ["extra.test.ts", "nachbau-e2e.test.ts", "phasen.test.ts"]);
  assert.deepEqual([reihe.tests, reihe.pass, reihe.fail, reihe.skipped, reihe.exit_code, reihe.ergebnis], [4, 4, 0, 0, 0, "grün"]);
  assert.equal(beleg.commit, sha);
  assert.equal(beleg.kandidat_digest, KANDIDAT_DIGEST);
});

test("Pflichtsuite image/openai/: übersprungen, offen, fehlgeschlagen, Abbruch, fehlende Datei, Zeitüberschreitung → rot", (t) => {
  const cases: [string, Record<string, string | null>, RegExp, number?][] = [
    ["übersprungen", { "phasen.test.ts": suiteTest("phase", "", "{ skip: 'als root' }") }, /übersprungen/],
    ["offen", { "phasen.test.ts": suiteTest("phase", "", "{ todo: true }") }, /offen/],
    ["fehlgeschlagen", { "phasen.test.ts": suiteTest("phase", "assert.ok(false);") }, /gescheitert|fehlgeschlagen/],
    ["Abbruch", { "nachbau-e2e.test.ts": suiteTest("e2e", "process.kill(process.pid, 'SIGKILL');") }, /gescheitert/],
    ["Datei fehlt", { "nachbau-e2e.test.ts": null }, /fehlt/],
    ["Zeitüberschreitung", { "nachbau-e2e.test.ts": suiteTest("e2e", "return new Promise(() => setInterval(() => {}, 1000));") }, /Zeit/, 3000],
  ];
  for (const [label, suite, grund, suiteTimeoutMs] of cases) {
    const { repo, sha } = kleinerStand(t, suite);
    const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: kleineFaelle, faelleCode: alleGruen, suiteTimeoutMs });
    assert.equal(beleg.ergebnis, "rot", label);
    assert.equal(beleg.testreihen.length, 1, label);
    assert.equal(beleg.testreihen[0].ergebnis, "rot", label);
    assert.match(beleg.testreihen[0].grund ?? "", grund, label);
    assert.match(beleg.gruende.join(" "), /image\/openai/, label);
    assert.ok(beleg.faelle.every((f) => f.ergebnis === "grün"), label);
    if (label === "übersprungen") assert.equal(beleg.testreihen[0].skipped, 1, label);
    if (label === "offen") assert.equal(beleg.testreihen[0].todo, 1, label);
    if (label === "Abbruch") assert.notEqual(beleg.testreihen[0].exit_code, 0, label);
  }
});

test("Pflichtsuite image/openai/ fehlt im Stand → rot", (t) => {
  const repo = tempRepo(t);
  mkdirSync(join(repo, "runner"));
  writeFileSync(join(repo, "runner", "main.test.ts"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n');
  const sha = commitAll(repo);
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: kleineFaelle, faelleCode: alleGruen });
  assert.equal(beleg.ergebnis, "rot");
  assert.equal(beleg.testreihen[0].ergebnis, "rot");
  assert.equal(beleg.testreihen[0].tests, 0);
});

test("Verify-SHA lässt einen falschen SHA fälschlich durch → Pflicht-Negativfälle und Beleg rot", { skip: ohneCommit }, (t) => {
  const { repo, sha } = mutierterStand(t, [
    ["if (verify.sha !== head) return", "if (false) return"],
    ["if (verify.sha !== expected.sha) return", "if (false) return"],
  ]);
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha });
  assert.equal(beleg.ergebnis, "rot");
  for (const f of beleg.faelle.filter((f) => f.tor === "Verify-SHA")) {
    assert.equal(f.ergebnis, f.art === "negativ" ? "rot" : "grün", f.name);
    if (f.art === "negativ") assert.notEqual(f.exitcode, 0);
  }
  assert.ok(beleg.faelle.filter((f) => f.tor === "Wiederholungssperre").every((f) => f.ergebnis === "grün"));
});

test("Wiederholungssperre lässt wiederholte Läufe fälschlich durch → Pflicht-Negativfälle und Beleg rot", { skip: ohneCommit }, (t) => {
  const { repo, sha } = mutierterStand(t, [
    ["(s.lostRetries ?? 0) < 1)", "(s.lostRetries ?? 0) < 99)"],
    ["    if (prFailureAt) {", "    if (false) {"],
  ]);
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha });
  assert.equal(beleg.ergebnis, "rot");
  const negativ = beleg.faelle.filter((f) => f.tor === "Wiederholungssperre" && f.art === "negativ");
  assert.equal(negativ.length, 2);
  assert.ok(negativ.every((f) => f.ergebnis === "rot" && f.exitcode !== 0));
  assert.ok(beleg.faelle.filter((f) => f.tor === "Verify-SHA").every((f) => f.ergebnis === "grün"));
});

test("Fehlender Commit → rot, kein Fall läuft; Beleg nennt trotzdem erwarteten Commit und Digest", (t) => {
  const { repo } = kleinerStand(t);
  const beleg = pruefeLaeufer({ repo });
  assert.equal(beleg.ergebnis, "rot");
  assert.equal(beleg.commit, null);
  assert.equal(beleg.commit_erwartet, COMMIT);
  assert.equal(beleg.kandidat_digest, KANDIDAT_DIGEST);
  assert.deepEqual(beleg.faelle, []);
  assert.match(beleg.gruende.join(" "), /nicht vorhanden/);
});

test("Abweichender Commit → rot, kein Fall läuft", (t) => {
  const { repo, sha } = kleinerStand(t);
  const beleg = pruefeLaeufer({ repo, commit: sha, faelle: kleineFaelle, faelleCode: alleGruen });
  assert.equal(beleg.ergebnis, "rot");
  assert.equal(beleg.commit, sha);
  assert.deepEqual(beleg.faelle, []);
  assert.match(beleg.gruende.join(" "), /weicht/);
});

test("Kleiner Stand mit grünen Fällen ist grün (Gegenprobe für die Rot-Fälle)", (t) => {
  const { repo, sha } = kleinerStand(t);
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: kleineFaelle, faelleCode: alleGruen });
  assert.deepEqual(beleg.gruende, []);
  assert.equal(beleg.ergebnis, "grün");
});

test("Übersprungener, fehlender oder abgebrochener Fall → rot", (t) => {
  const { repo, sha } = kleinerStand(t);
  const code = gruen("V positiv") +
    `test("V negativ", { skip: true }, () => {});\n` + // übersprungen
    // "W positiv" fehlt ganz
    `test("W negativ", () => { process.kill(process.pid, "SIGKILL"); });\n`; // Abbruch
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: kleineFaelle, faelleCode: code });
  assert.equal(beleg.ergebnis, "rot");
  assert.equal(fall(beleg, "V positiv").ergebnis, "grün");
  assert.equal(fall(beleg, "V negativ").ergebnis, "rot");
  assert.equal(fall(beleg, "V negativ").uebersprungen, 1);
  assert.equal(fall(beleg, "W positiv").ergebnis, "rot");
  assert.equal(fall(beleg, "W positiv").tests, 0);
  assert.equal(fall(beleg, "W negativ").ergebnis, "rot");
  assert.notEqual(fall(beleg, "W negativ").exitcode, 0);
});

test("Zeitüberschreitung eines Falls → rot", (t) => {
  const { repo, sha } = kleinerStand(t);
  const code = kleineFaelle.slice(0, 3).map((f) => gruen(f.name)).join("") + `test("W negativ", () => new Promise(() => setInterval(() => {}, 1000)));\n`;
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: kleineFaelle, faelleCode: code, timeoutMs: 3000 });
  assert.equal(beleg.ergebnis, "rot");
  assert.equal(fall(beleg, "W negativ").ergebnis, "rot");
  assert.match(fall(beleg, "W negativ").grund ?? "", /Zeit/);
});

test("Ohne Pflicht-Negativfall oder Positivfall je Prüftor → rot", (t) => {
  const { repo, sha } = kleinerStand(t);
  const ohneNegativ = kleineFaelle.filter((f) => f.name !== "W negativ");
  const beleg = pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: ohneNegativ, faelleCode: alleGruen });
  assert.equal(beleg.ergebnis, "rot");
  assert.match(beleg.gruende.join(" "), /Wiederholungssperre/);
});

test("Der Arbeitsbaum des geprüften Repos bleibt unverändert", (t) => {
  const { repo, sha } = kleinerStand(t);
  writeFileSync(join(repo, "lokal.txt"), "nicht eingecheckt");
  const vorher = execFileSync("bash", ["-c", "git status --porcelain; ls -A"], { cwd: repo, encoding: "utf8" });
  pruefeLaeufer({ repo, commit: sha, erwartet: sha, faelle: kleineFaelle, faelleCode: alleGruen });
  assert.equal(execFileSync("bash", ["-c", "git status --porcelain; ls -A"], { cwd: repo, encoding: "utf8" }), vorher);
});

test("Kommandozeile: roter Beleg wird geschrieben, Exitcode 1; ohne Zieldatei Exitcode 2", (t) => {
  const { repo } = kleinerStand(t);
  const out = mkdtempSync(join(tmpdir(), "sf-laeufer-beleg-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const cli = (...args: string[]) => spawnSync(process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "laeufer-pruefung.ts"), ...args], { encoding: "utf8" });
  const datei = join(out, "beleg.json");
  const r = cli(datei, "--repo", repo);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(readFileSync(datei, "utf8")).ergebnis, "rot");
  assert.equal(cli().status, 2);
});

test("Fallliste passt zur Falldatei: jeder Name kommt dort genau einmal als Test vor", () => {
  const code = readFileSync(join(import.meta.dirname, "laeufer-pruefung.faelle.ts"), "utf8");
  assert.equal(FAELLE.length, 8);
  for (const f of FAELLE) assert.equal(code.split(`test(${JSON.stringify(f.name)},`).length - 1, 1, f.name);
});
