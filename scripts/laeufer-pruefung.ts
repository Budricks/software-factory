#!/usr/bin/env node
// Nachweis 3 für #30 (#71): Läufer-Prüftore Verify-SHA und Wiederholungssperre gegen den PR-#31-Stand.
//
// Aufruf (im Worker, nicht im Studio-Container):
//   node --experimental-strip-types scripts/laeufer-pruefung.ts <ergebnis.json> [--repo <pfad>] [--commit <ref>]
//
// Holt den Läufer-Stand genau des Commits COMMIT per `git archive` in ein Temp-Verzeichnis (der Arbeitsbaum bleibt
// unberührt), hängt die Fälle aus laeufer-pruefung.faelle.ts an dessen runner/main.test.ts an und führt jeden Fall
// einzeln in einem eigenen Node-Prozess aus. Ergebnis: JSON-Beleg mit vollem Commit, Kandidaten-Digest und je Fall
// Name, Exitcode und Ergebnis. Exitcode 0 = grün, 1 = rot, 2 = falscher Aufruf (kein Beleg).
// Fehlender oder abweichender Commit, Abbruch, Zeitüberschreitung, übersprungene oder fehlende Tests → rot.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const COMMIT = "8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919";
export const KANDIDAT_DIGEST = "sha256:a7d9a38934ac9dd302cfe6cff592f281a50b05d6390ea30d22db340a95788fa1";
export const TORE = ["Verify-SHA", "Wiederholungssperre"] as const;

export type Fall = { name: string; tor: (typeof TORE)[number]; art: "positiv" | "negativ"; erwartet: string };
export type FallErgebnis = Fall & {
  pflicht: boolean; exitcode: number | null; signal: string | null;
  tests: number; bestanden: number; uebersprungen: number; ergebnis: "grün" | "rot"; grund?: string;
};
export type Beleg = {
  version: 1; nachweis: 3; bezug: string; zeitpunkt: string; node: string;
  commit: string | null; commit_erwartet: string; kandidat_digest: string;
  laeufer_baum: string | null; faelle_sha256: string; skript_commit: string | null;
  ergebnis: "grün" | "rot"; gruende: string[]; faelle: FallErgebnis[];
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

type Optionen = { repo: string; commit?: string; erwartet?: string; faelle?: Fall[]; faelleCode?: string; timeoutMs?: number };

const git = (repo: string, args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });

function fuehreAus(dir: string, fall: Fall, timeoutMs: number): FallErgebnis {
  const env: Record<string, string | undefined> = { ...process.env, SF_NACHWEIS3_FALL: fall.name };
  delete env.NODE_TEST_CONTEXT; // sonst meldet ein verschachteltes `node --test` an den äußeren Testlauf statt per TAP
  delete env.NODE_OPTIONS;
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

/** Roter Beleg ohne Fälle; Ausgangspunkt jedes Laufs. */
export function roterBeleg(erwartet: string, code: string): Beleg {
  return {
    version: 1, nachweis: 3, bezug: "#30 (Läufer-Prüftore, PR #31)", zeitpunkt: new Date().toISOString(), node: process.version,
    commit: null, commit_erwartet: erwartet, kandidat_digest: KANDIDAT_DIGEST, laeufer_baum: null,
    faelle_sha256: createHash("sha256").update(code).digest("hex"),
    skript_commit: git(import.meta.dirname, ["rev-parse", "--verify", "--quiet", "HEAD"]).stdout?.trim() || null, ergebnis: "rot", gruende: [], faelle: [],
  };
}

const faelleDatei = () => readFileSync(join(import.meta.dirname, "laeufer-pruefung.faelle.ts"), "utf8");

export function pruefeLaeufer(opt: Optionen): Beleg {
  const erwartet = opt.erwartet ?? COMMIT;
  const faelle = opt.faelle ?? FAELLE;
  const code = opt.faelleCode ?? faelleDatei();
  const beleg = roterBeleg(erwartet, code);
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
    writeFileSync(join(dir, GERUEST), `${geruest.replace(IMPORT, FILTER)}\n\n// ---------- Nachweis 3 (#71) ----------\n${code}`);
    for (const fall of faelle) beleg.faelle.push(fuehreAus(dir, fall, opt.timeoutMs ?? 60_000));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const f of beleg.faelle) if (f.ergebnis === "rot") beleg.gruende.push(`${f.name}: ${f.grund}`);
  if (beleg.gruende.length === 0) beleg.ergebnis = "grün";
  return beleg;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  const wert = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const repo = wert("--repo") ?? join(import.meta.dirname, "..");
  const commit = wert("--commit");
  const [ziel, ...rest] = args;
  if (!ziel || rest.length || ziel.startsWith("--")) {
    console.error("Aufruf: laeufer-pruefung.ts <ergebnis.json> [--repo <pfad>] [--commit <ref>]");
    process.exit(2);
  }
  let beleg: Beleg;
  try { beleg = pruefeLaeufer({ repo: resolve(repo), commit }); }
  catch (e) {
    beleg = roterBeleg(COMMIT, faelleDatei());
    beleg.gruende.push(`Abbruch: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  }
  writeFileSync(ziel, JSON.stringify(beleg, null, 2) + "\n");
  for (const f of beleg.faelle) console.log(`${f.ergebnis === "grün" ? "✔" : "✖"} [${f.tor}/${f.art}] ${f.name} (Exit ${f.exitcode})`);
  for (const g of beleg.gruende) console.error(`rot: ${g}`);
  console.log(`Nachweis 3: ${beleg.ergebnis} – Commit ${beleg.commit ?? "fehlt"}, Kandidat ${beleg.kandidat_digest}, Beleg ${ziel}`);
  process.exit(beleg.ergebnis === "grün" ? 0 : 1);
}
