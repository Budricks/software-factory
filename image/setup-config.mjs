// Einziger Setup-Merge für Job-Skripte (CLI) und Runner (Import).
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const BASIS = ".factory/setup.json";
const SETUP_D = ".factory/setup.d";
const MAX_BYTES = 4 * 1024 * 1024; // Gesamtbudget für fremde Dateien im Runner
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const objekt = (wert) => wert !== null && typeof wert === "object" && !Array.isArray(wert);
const fehler = (datei, meldung) => new Error(`${JSON.stringify(datei)}: ${meldung}`);

function verzeichnis(pfad) {
  try { return lstatSync(pfad); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
}

function lesen(repo, datei, budget) {
  let roh;
  try {
    const fd = openSync(join(repo, datei), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw fehler(datei, "keine reguläre Datei.");
      if (stat.size > budget.bytes) throw fehler(datei, "Setup-Dateien überschreiten zusammen 4 MiB.");
      const buf = Buffer.alloc(stat.size + 1);
      let n = 0;
      while (n < buf.length) {
        const gelesen = readSync(fd, buf, n, buf.length - n, null);
        if (gelesen === 0) break;
        n += gelesen;
      }
      if (n !== stat.size) throw fehler(datei, "Dateigröße hat sich beim Lesen geändert.");
      budget.bytes -= n;
      roh = buf.subarray(0, n);
    } finally { closeSync(fd); }
  } catch (e) {
    if (e.code) throw fehler(datei, "Datei nicht lesbar (reguläre Datei ohne Symlink erwartet).");
    throw e;
  }
  try { return JSON.parse(utf8.decode(roh)); }
  catch { throw fehler(datei, "leere Datei oder ungültiges UTF-8-JSON."); }
}

/** Liefert zusammengesetztes JSON oder null für den unveränderten Altpfad (keine *.json-Fragmente). */
export function mergeSetup(repo) {
  let dateien;
  try {
    // Wie der Runner bisher: Einer verlinkten .factory nicht folgen.
    if (!verzeichnis(join(repo, ".factory"))?.isDirectory()) return null;
    const dir = verzeichnis(join(repo, SETUP_D));
    if (!dir) return null;
    if (!dir.isDirectory()) throw fehler(SETUP_D, "reguläres Verzeichnis ohne Symlink erwartet.");
    dateien = readdirSync(join(repo, SETUP_D)).filter((name) => name.endsWith(".json")).sort();
  } catch (e) {
    if (e.code) throw fehler(SETUP_D, "Verzeichnis nicht lesbar.");
    throw e;
  }
  if (!dateien.length) return null;

  const budget = { bytes: MAX_BYTES };
  const basis = lesen(repo, BASIS, budget);
  if (!objekt(basis) || (basis.checks !== undefined && !objekt(basis.checks))) {
    throw fehler(BASIS, 'JSON-Objekt mit optionalem "checks"-Objekt erwartet.');
  }
  const { checks: basisChecks = {}, ...rest } = basis;
  const checks = new Map(Object.entries(basisChecks).map(([name, befehl]) => [name, { befehl, datei: BASIS }]));
  for (const name of dateien) {
    const datei = `${SETUP_D}/${name}`;
    const fragment = lesen(repo, datei, budget);
    if (!objekt(fragment)) throw fehler(datei, 'JSON-Objekt mit "checks" erwartet.');
    for (const schluessel of ["install", "preview"]) {
      if (Object.hasOwn(fragment, schluessel)) throw fehler(datei, `"${schluessel}" ist nur in ${BASIS} erlaubt.`);
    }
    if (!objekt(fragment.checks)) throw fehler(datei, '"checks"-Objekt erwartet.');
    for (const [check, befehl] of Object.entries(fragment.checks)) {
      if (!check || typeof befehl !== "string" || !befehl.length) {
        throw fehler(datei, "Checks brauchen einen Namen und einen nicht leeren Befehl.");
      }
      const vorhanden = checks.get(check);
      if (vorhanden) throw new Error(`Doppelter Check ${JSON.stringify(check)} in ${JSON.stringify(vorhanden.datei)} und ${JSON.stringify(datei)}.`);
      checks.set(check, { befehl, datei });
    }
  }
  // Direkt als JSON schreiben: Ein JS-Objekt würde numerische Namen vorziehen und die Dateireihenfolge verlieren.
  const eintraege = [...checks].map(([name, { befehl }]) => `${JSON.stringify(name)}:${JSON.stringify(befehl)}`);
  const kopf = JSON.stringify(rest);
  return `${kopf.slice(0, -1)}${kopf === "{}" ? "" : ","}"checks":{${eintraege.join(",")}}}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const setup = mergeSetup(process.cwd());
    if (setup !== null) process.stdout.write(setup);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}
