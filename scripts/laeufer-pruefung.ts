#!/usr/bin/env node
// Nachweis 3 für #30 (#71): Läufer-Prüftore Verify-SHA und Wiederholungssperre gegen den PR-#31-Stand.
//
// Aufruf (im Worker, nicht im Studio-Container):
//   node --experimental-strip-types scripts/laeufer-pruefung.ts <ergebnis.json> --kandidat-digest sha256:<64 hex> \
//     [--repo <pfad>] [--commit <ref>]
//
// Den Kandidaten-Digest misst nur der Studio-Beleg (studio-image-check.sh); dieses Skript übernimmt ihn als Pflicht-Argument
// und bleibt offline (Entscheidung A in #79). Neben der Ergebnisdatei entsteht <ergebnis.json>.sha256 im Format von
// sha256sum ("<64 hex>  <dateiname>"), wie result.json.sha256 beim Studio-Beleg. Gepostet wird mit der Marke MARKE.
//
// Holt den Läufer-Stand genau des Commits COMMIT per `git archive` in ein Temp-Verzeichnis (der Arbeitsbaum bleibt
// unberührt), hängt die Fälle aus laeufer-pruefung.faelle.ts an dessen runner/main.test.ts an und führt jeden Fall
// einzeln in einem eigenen Node-Prozess aus. Ergebnis: JSON-Beleg mit vollem Commit, Kandidaten-Digest und je Fall
// Name, Exitcode und Ergebnis. Exitcode 0 = grün, 1 = rot, 2 = falscher Aufruf (kein Beleg).
// Fehlender oder abweichender Commit, Abbruch, Zeitüberschreitung, übersprungene oder fehlende Tests → rot.
//
// Im selben Lauf und Beleg: Nachweis 2, Teil Pflichtsuite image/openai/ (Entscheidung A in #49, 11.12.2026). Sie kann im
// Kandidaten-Abbild nicht laufen (nachbau-e2e.test.ts importiert runner/, phasen.test.ts liest Repo-Dateien), deshalb
// läuft sie hier vollständig aus demselben Stand: alle Testdateien des Ordners, Zählung je Suite. Übersprungene,
// offene, abgebrochene oder fehlgeschlagene Tests, Zeitüberschreitung oder eine fehlende Pflichtdatei → rot.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export const COMMIT = "8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919";
/** Marke des geposteten Nachweis-3-Belegs; bewusst verschieden von der Image-Check-Marke (factory-image-check). */
export const MARKE = "<!-- software-factory:nachweis-3 -->";
/** Genau `sha256:` + 64 Kleinbuchstaben-Hex. */
export const DIGEST_FORM = /^sha256:[0-9a-f]{64}$/;
export const TORE = ["Verify-SHA", "Wiederholungssperre"] as const;

export type Fall = { name: string; tor: (typeof TORE)[number]; art: "positiv" | "negativ"; erwartet: string };
export type FallErgebnis = Fall & {
  pflicht: boolean; exitcode: number | null; signal: string | null;
  tests: number; bestanden: number; uebersprungen: number; ergebnis: "grün" | "rot"; grund?: string;
};
/** Pflichtsuiten, die im Worker aus dem geprüften Stand laufen (Ordner relativ zur Repo-Wurzel, Pflichtdateien darin). */
export const PFLICHTSUITEN = [{ name: "image/openai", dateien: ["nachbau-e2e.test.ts", "phasen.test.ts"] }] as const;
export type TestreiheErgebnis = {
  nachweis: 2; name: string; dateien: string[]; tests: number; pass: number; fail: number; skipped: number;
  cancelled: number; todo: number; exit_code: number | null; signal: string | null; ergebnis: "grün" | "rot"; grund?: string;
};
export type Beleg = {
  version: 1; nachweis: 3; bezug: string; zeitpunkt: string; node: string;
  commit: string | null; commit_erwartet: string; kandidat_digest: string;
  laeufer_baum: string | null; faelle_sha256: string; skript_commit: string | null;
  ergebnis: "grün" | "rot"; gruende: string[]; faelle: FallErgebnis[]; testreihen: TestreiheErgebnis[];
};

const V = "Nachweis 3 / Verify-SHA / ";
const W = "Nachweis 3 / Wiederholungssperre / ";
/** Muss zu den Testnamen in laeufer-pruefung.faelle.ts passen (abgesichert durch den Worker-Test). */
export const FAELLE: Fall[] = [
  { name: `${V}positiv: Bau-Nachweis auf dem gepushten Head wird angenommen`, tor: "Verify-SHA", art: "positiv", erwartet: "angenommen" },
  { name: `${V}Pflicht-Negativfall: falscher SHA im Bau-Nachweis wird abgelehnt`, tor: "Verify-SHA", art: "negativ", erwartet: "abgelehnt" },
  { name: `${V}positiv: Abnahme-Nachweis auf dem erwarteten PR-Head wird angenommen`, tor: "Verify-SHA", art: "positiv", erwartet: "angenommen" },
  { name: `${V}Pflicht-Negativfall: falscher SHA im Abnahme-Nachweis wird abgelehnt`, tor: "Verify-SHA", art: "negativ", erwartet: "abgelehnt" },
  { name: `${W}positiv: ein verlorener Lauf wird einmal neu gestartet`, tor: "Wiederholungssperre", art: "positiv", erwartet: "gestartet" },
  { name: `${W}Pflicht-Negativfall: wiederholter verlorener Lauf wird gesperrt`, tor: "Wiederholungssperre", art: "negativ", erwartet: "gesperrt" },
  { name: `${W}Pflicht-Negativfall: wiederholter Abnahmestart ohne neue Freigabe bleibt gesperrt`, tor: "Wiederholungssperre", art: "negativ", erwartet: "gesperrt" },
  { name: `${W}positiv: nach berechtigter Freigabe startet die Abnahme erneut`, tor: "Wiederholungssperre", art: "positiv", erwartet: "gestartet" },
];

const GERUEST = "runner/main.test.ts";
const IMPORT = 'import { test } from "node:test";';
// Registriert nur den Test, dessen Name in SF_NACHWEIS3_FALL steht. So laufen keine anderen Tests mit und kein Node
// zählt herausgefilterte Tests als übersprungen.
const FILTER = 'import { test as nachweis3Test } from "node:test";\n' +
  "const test = ((name: string, ...rest: any[]) => name === process.env.SF_NACHWEIS3_FALL ? " +
  "(nachweis3Test as any)(name, ...rest) : undefined) as unknown as typeof nachweis3Test;";

type Optionen = {
  repo: string; kandidatDigest: string; commit?: string; erwartet?: string; faelle?: Fall[]; faelleCode?: string; timeoutMs?: number; suiteTimeoutMs?: number;
};

const ohneTestKontext = (extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT; // sonst meldet ein verschachteltes `node --test` an den äußeren Testlauf statt per TAP
  delete env.NODE_OPTIONS;
  return env;
};
const TESTDATEI = /\.test\.(ts|mts|js|mjs)$/;
const alleTestdateien = (dir: string, rel = ""): string[] => readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) =>
  e.name === "node_modules" ? [] : e.isDirectory() ? alleTestdateien(dir, join(rel, e.name))
    : e.isFile() && TESTDATEI.test(e.name) ? [join(rel, e.name)] : []).sort();

const git = (repo: string, args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });

function fuehreAus(dir: string, fall: Fall, timeoutMs: number): FallErgebnis {
  const env = ohneTestKontext({ SF_NACHWEIS3_FALL: fall.name });
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "--test-reporter=tap", GERUEST],
    { cwd: dir, env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  const zahl = (key: string) => {
    const m = String(r.stdout ?? "").match(new RegExp(`^# ${key} (\\d+)$`, "m"));
    return m ? Number(m[1]) : null;
  };
  const tests = zahl("tests"), pass = zahl("pass"), fail = zahl("fail"), abgebrochen = zahl("cancelled");
  const skipped = zahl("skipped"), todo = zahl("todo");
  const ergebnis: FallErgebnis = { ...fall, pflicht: fall.art === "negativ", exitcode: r.status, signal: r.signal ?? null,
    tests: tests ?? 0, bestanden: pass ?? 0, uebersprungen: (skipped ?? 0) + (todo ?? 0), ergebnis: "rot" };
  let grund: string | undefined;
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") grund = `Zeitüberschreitung nach ${timeoutMs} ms`;
  else if (r.signal) grund = `Abbruch durch Signal ${r.signal}`;
  else if (tests === null || pass === null) grund = "Abbruch: keine Testzusammenfassung";
  else if (ergebnis.uebersprungen > 0) grund = "Test übersprungen";
  else if (tests !== 1) grund = tests === 0 ? "Fall im Stand nicht gefunden (0 Tests)" : `${tests} statt 1 Test`;
  // Eine Datei ohne Test meldet Node selbst als einen bestandenen Test (unter dem Dateinamen).
  else if (!String(r.stdout).split("\n").some((z) => /^(not )?ok 1 - /.test(z) && z.replace(/^(not )?ok 1 - /, "") === fall.name)) {
    ergebnis.tests = 0;
    grund = "Fall im Stand nicht gefunden";
  }
  else if (r.status !== 0 || pass !== 1 || fail !== 0 || abgebrochen !== 0) {
    grund = fall.art === "negativ" ? `Prüftor hat nicht ${fall.erwartet}: Fall gescheitert` : "Fall gescheitert";
  }
  if (grund) ergebnis.grund = grund;
  else ergebnis.ergebnis = "grün";
  return ergebnis;
}

/** Eine Pflichtsuite vollständig ausführen: alle Testdateien des Ordners (rekursiv, ohne node_modules), TAP-Zählung. */
function fuehreSuiteAus(stand: string, suite: (typeof PFLICHTSUITEN)[number], timeoutMs: number): TestreiheErgebnis {
  const dir = join(stand, suite.name);
  const e: TestreiheErgebnis = { nachweis: 2, name: suite.name, dateien: [], tests: 0, pass: 0, fail: 0, skipped: 0,
    cancelled: 0, todo: 0, exit_code: null, signal: null, ergebnis: "rot" };
  if (!existsSync(dir)) return { ...e, grund: `Ordner ${suite.name} fehlt im Stand` };
  e.dateien = alleTestdateien(dir);
  const fehlt = suite.dateien.filter((d) => !e.dateien.includes(d));
  if (fehlt.length) return { ...e, grund: `Pflichtdatei fehlt: ${fehlt.join(", ")}` };
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--test", "--test-reporter=tap", ...e.dateien],
    { cwd: dir, env: ohneTestKontext(), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
  e.exit_code = r.status;
  e.signal = r.signal ?? null;
  // Letzter nicht eingerückter Zusammenfassungsblock; fehlt eine Zahl, gilt die Zusammenfassung als fehlend.
  const zahlen: Record<string, number> = {};
  for (const m of String(r.stdout ?? "").matchAll(/^# (tests|pass|fail|skipped|cancelled|todo) (\d+)$/gm)) zahlen[m[1]] = Number(m[2]);
  const vollstaendig = ["tests", "pass", "fail", "skipped", "cancelled", "todo"].every((k) => k in zahlen);
  if (vollstaendig) Object.assign(e, { tests: zahlen.tests, pass: zahlen.pass, fail: zahlen.fail, skipped: zahlen.skipped,
    cancelled: zahlen.cancelled, todo: zahlen.todo });
  let grund: string | undefined;
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") grund = `Zeitüberschreitung nach ${timeoutMs} ms`;
  else if (r.signal) grund = `Abbruch durch Signal ${r.signal}`;
  else if (!vollstaendig) grund = "Abbruch: keine vollständige Testzusammenfassung";
  else if (e.skipped > 0) grund = `${e.skipped} Tests übersprungen`;
  else if (e.todo > 0) grund = `${e.todo} Tests offen (todo)`;
  else if (e.cancelled > 0) grund = `Abbruch: ${e.cancelled} Tests abgebrochen`;
  else if (e.tests === 0) grund = "keine Tests";
  else if (r.status !== 0 || e.fail > 0 || e.pass !== e.tests) grund = `Testreihe gescheitert: ${e.fail} fehlgeschlagen, Exit ${r.status}`;
  if (grund) e.grund = grund;
  else e.ergebnis = "grün";
  return e;
}

/** Roter Beleg ohne Fälle; Ausgangspunkt jedes Laufs. */
export function roterBeleg(erwartet: string, code: string, kandidatDigest: string): Beleg {
  return {
    version: 1, nachweis: 3, bezug: "#30 (Läufer-Prüftore und Pflichtsuite image/openai/, PR #31)", zeitpunkt: new Date().toISOString(), node: process.version,
    commit: null, commit_erwartet: erwartet, kandidat_digest: kandidatDigest, laeufer_baum: null,
    faelle_sha256: createHash("sha256").update(code).digest("hex"),
    skript_commit: git(import.meta.dirname, ["rev-parse", "--verify", "--quiet", "HEAD"]).stdout?.trim() || null, ergebnis: "rot", gruende: [], faelle: [], testreihen: [],
  };
}

const faelleDatei = () => readFileSync(join(import.meta.dirname, "laeufer-pruefung.faelle.ts"), "utf8");

export function pruefeLaeufer(opt: Optionen): Beleg {
  const erwartet = opt.erwartet ?? COMMIT;
  const faelle = opt.faelle ?? FAELLE;
  const code = opt.faelleCode ?? faelleDatei();
  const beleg = roterBeleg(erwartet, code, opt.kandidatDigest);
  for (const tor of TORE) {
    for (const art of ["positiv", "negativ"] as const) {
      if (!faelle.some((f) => f.tor === tor && f.art === art)) {
        beleg.gruende.push(`Prüftor ${tor}: kein ${art === "negativ" ? "Pflicht-Negativfall" : "Positivfall"}.`);
      }
    }
  }
  const ref = opt.commit ?? erwartet;
  const aufgeloest = git(opt.repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (aufgeloest.status !== 0) {
    beleg.gruende.push(`Commit ${ref} ist im Repo nicht vorhanden (git fetch origin ${erwartet}).`);
    return beleg;
  }
  beleg.commit = aufgeloest.stdout.trim();
  if (beleg.commit !== erwartet) {
    beleg.gruende.push(`Commit ${beleg.commit} weicht vom erwarteten ${erwartet} ab.`);
    return beleg;
  }
  beleg.laeufer_baum = git(opt.repo, ["rev-parse", "--verify", "--quiet", `${beleg.commit}:runner`]).stdout.trim() || null;

  const dir = mkdtempSync(join(tmpdir(), "sf-nachweis3-"));
  try {
    const tar = join(dir, "stand.tar");
    const archiv = git(opt.repo, ["archive", "--format=tar", "-o", tar, beleg.commit]);
    const entpackt = archiv.status === 0 ? spawnSync("tar", ["-xf", tar, "-C", dir]) : archiv;
    if (entpackt.status !== 0) {
      beleg.gruende.push(`Stand von ${beleg.commit} nicht entpackbar.`);
      return beleg;
    }
    let geruest = "";
    try { geruest = readFileSync(join(dir, GERUEST), "utf8"); } catch {}
    if (geruest.split(IMPORT).length !== 2) {
      beleg.gruende.push(`Testgerüst ${GERUEST} im Stand nicht erkannt.`);
      return beleg;
    }
    // Pflichtsuiten zuerst, solange der Stand noch unverändert ist (vor dem Anhängen der Fälle an das Testgerüst).
    for (const suite of PFLICHTSUITEN) beleg.testreihen.push(fuehreSuiteAus(dir, suite, opt.suiteTimeoutMs ?? 600_000));
    writeFileSync(join(dir, GERUEST), `${geruest.replace(IMPORT, FILTER)}\n\n// ---------- Nachweis 3 (#71) ----------\n${code}`);
    for (const fall of faelle) beleg.faelle.push(fuehreAus(dir, fall, opt.timeoutMs ?? 60_000));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const f of beleg.faelle) if (f.ergebnis === "rot") beleg.gruende.push(`${f.name}: ${f.grund}`);
  for (const r of beleg.testreihen) if (r.ergebnis === "rot") beleg.gruende.push(`Pflichtsuite ${r.name}: ${r.grund}`);
  if (beleg.gruende.length === 0) beleg.ergebnis = "grün";
  return beleg;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  const wert = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const repo = wert("--repo") ?? join(import.meta.dirname, "..");
  const commit = wert("--commit");
  const kandidatDigest = wert("--kandidat-digest");
  const [ziel, ...rest] = args;
  const aufruf = "Aufruf: laeufer-pruefung.ts <ergebnis.json> --kandidat-digest sha256:<64 hex> [--repo <pfad>] [--commit <ref>]";
  if (!ziel || rest.length || ziel.startsWith("--")) {
    console.error(aufruf);
    process.exit(2);
  }
  if (kandidatDigest === undefined || !DIGEST_FORM.test(kandidatDigest)) {
    console.error(`${kandidatDigest === undefined ? "--kandidat-digest fehlt" : `--kandidat-digest ungültig: ${JSON.stringify(kandidatDigest)}`}` +
      ` (genau sha256:<64 hex>, Kleinbuchstaben; gemessen im Studio-Beleg).\n${aufruf}`);
    process.exit(2);
  }
  let beleg: Beleg;
  try { beleg = pruefeLaeufer({ repo: resolve(repo), kandidatDigest, commit }); }
  catch (e) {
    beleg = roterBeleg(COMMIT, faelleDatei(), kandidatDigest);
    beleg.gruende.push(`Abbruch: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  }
  const text = JSON.stringify(beleg, null, 2) + "\n";
  writeFileSync(ziel, text);
  // Format wie `sha256sum <datei>` im Ordner der Datei (zwei Leerzeichen, Dateiname ohne Pfad), wie result.json.sha256.
  writeFileSync(`${ziel}.sha256`, `${createHash("sha256").update(text).digest("hex")}  ${basename(ziel)}\n`);
  for (const r of beleg.testreihen) {
    console.log(`${r.ergebnis === "grün" ? "✔" : "✖"} [Nachweis 2/Testreihe] ${r.name}: ${r.tests} Tests, ${r.pass} bestanden, ` +
      `${r.fail} fehlgeschlagen, ${r.skipped} übersprungen, ${r.cancelled} abgebrochen, ${r.todo} offen (Exit ${r.exit_code})`);
  }
  for (const f of beleg.faelle) console.log(`${f.ergebnis === "grün" ? "✔" : "✖"} [${f.tor}/${f.art}] ${f.name} (Exit ${f.exitcode})`);
  for (const g of beleg.gruende) console.error(`rot: ${g}`);
  console.log(`Nachweis 3: ${beleg.ergebnis} – Commit ${beleg.commit ?? "fehlt"}, Kandidat ${beleg.kandidat_digest}, Beleg ${ziel} (sha256 in ${ziel}.sha256)`);
  process.exit(beleg.ergebnis === "grün" ? 0 : 1);
}
