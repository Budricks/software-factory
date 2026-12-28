// Einziger Setup-Merge für Job-Skripte (CLI) und Runner (Import).
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const BASIS = ".factory/setup.json";
const SETUP_D = ".factory/setup.d";
const MAX_BYTES = 4 * 1024 * 1024; // Gesamtbudget für fremde Dateien im Runner
const MAX_FRAGMENTS = 64;
const MAX_CHECK_BYTES = 128 * 1024;
const AUSNAHMEN = new Set(["README.md", ".gitkeep"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const objekt = (wert) => wert !== null && typeof wert === "object" && !Array.isArray(wert);
const fehler = (datei, meldung) => new Error(`${JSON.stringify(datei)}: ${meldung}`);

function pfadInfo(repo, datei) {
  try { return lstatSync(join(repo, datei)); }
  catch (e) {
    if (e.code !== "ENOENT") throw fehler(datei, "Pfad nicht lesbar.");
  }
}

// Auf bereits geparstem JSON: Ein Backslash überspringt das nächste Zeichen.
function stringEnde(text, start) {
  let ende = start + 1;
  while (text[ende] !== '"') ende += text[ende] === "\\" ? 2 : 1;
  return ende;
}

function unicodePruefen(text, datei) {
  // Im Rohtext prüfen: JSON.parse verwirft bei doppelten Schlüsseln den früheren Wert.
  for (let start = text.indexOf('"'); start !== -1;) {
    const ende = stringEnde(text, start);
    const token = text.slice(start, ende + 1);
    if (token.includes("\\u") && !JSON.parse(token).isWellFormed()) {
      throw fehler(datei, "JSON-String enthält ein isoliertes UTF-16-Surrogat.");
    }
    start = text.indexOf('"', ende + 1);
  }
}

function jqPruefen(text, diagnose) {
  const { status } = spawnSync("jq", ["-e", 'type == "object"'], {
    input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 5_000,
  });
  // Keine Parserausgabe übernehmen: Sie kann fremden Rohinhalt enthalten.
  if (status !== 0) throw new Error(`${diagnose}: JSON konnte mit jq nicht als Objekt validiert werden.`);
}

function checkTransportPruefen(name, befehl, datei) {
  if (name.includes("\0") || befehl.includes("\0")) {
    throw fehler(datei, "Check-Name und Befehl dürfen kein Nullzeichen enthalten (Bash kann es nicht übernehmen).");
  }
  // Linux mit 4-KiB-Seiten erlaubt pro argv-String 128 KiB inklusive Abschluss-Nullbyte.
  // Name und Befehl gehen an jq --arg, der Befehl außerdem an bash -lc.
  if ([name, befehl].some((wert) => Buffer.byteLength(wert) >= MAX_CHECK_BYTES)) {
    throw fehler(datei, "Check-Name oder Befehl ist für die Übergabe an Bash/jq zu lang (weniger als 128 KiB UTF-8 erwartet).");
  }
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
  let text, inhalt;
  try {
    text = utf8.decode(roh);
    inhalt = JSON.parse(text);
  } catch { throw fehler(datei, "leere Datei oder ungültiges UTF-8-JSON."); }
  unicodePruefen(text, datei);
  return { text, inhalt };
}

// JSON.parse liefert die Werte, aber JS sortiert ganzzahlige Schlüssel um.
// Im bereits validierten Text nur die direkten Schlüssel des checks-Objekts sammeln.
function geordneteChecks(text, checks, datei) {
  const namen = new Set();
  const tokens = /["{}\[\]]/g;
  const doppelpunkt = /[ \t\r\n]*:/y;
  let tiefe = 0;
  let inChecks = false;
  let checksGesehen = false;
  for (let token; (token = tokens.exec(text)); ) {
    switch (token[0]) {
      case "{": case "[": tiefe++; break;
      case "}": case "]": tiefe--; break;
      case '"': {
        const ende = stringEnde(text, token.index);
        tokens.lastIndex = ende + 1;
        if (tiefe !== 1 && !(tiefe === 2 && inChecks)) break;
        doppelpunkt.lastIndex = ende + 1;
        if (!doppelpunkt.test(text)) break; // String-Wert, kein Schlüssel
        const name = JSON.parse(text.slice(token.index, ende + 1));
        if (tiefe === 1) {
          inChecks = name === "checks";
          if (inChecks && checksGesehen) throw fehler(datei, 'Doppelter Schlüssel "checks".');
          checksGesehen ||= inChecks;
        } else {
          if (namen.has(name)) throw fehler(datei, `Doppelter Check ${JSON.stringify(name)}.`);
          namen.add(name);
        }
        break;
      }
    }
  }
  return [...namen].map((name) => [name, checks[name]]);
}

// Reserviere zuerst alle Originalnamen, damit ein Alias keinen anderen Check verdrängt.
function checkNamenAufloesen(checks) {
  const belegt = new Set(), mehrfach = new Set();
  for (const { name } of checks) {
    if (belegt.has(name)) mehrfach.add(name);
    belegt.add(name);
  }
  return checks.map(({ name, befehl, datei }, i) => {
    if (!mehrfach.has(name)) return [name, befehl];
    const lesbar = `${datei}: ${name}`;
    // Platz für einen eindeutigen Suffix lassen, auch bei sehr langen Originalnamen.
    const stamm = Buffer.byteLength(lesbar) < MAX_CHECK_BYTES - 16 ? lesbar : `${datei}: Check ${i + 1}`;
    let alias = stamm;
    for (let n = 2; belegt.has(alias); n++) alias = `${stamm} #${n}`;
    belegt.add(alias);
    return [alias, befehl];
  });
}

/** Liefert zusammengesetztes JSON oder null für den unveränderten Altpfad (keine *.json-Fragmente). */
export function mergeSetup(repo) {
  const factory = pfadInfo(repo, ".factory");
  if (factory?.isSymbolicLink()) throw fehler(".factory", "Verzeichnis darf kein Symlink sein.");
  if (!factory?.isDirectory()) return null;
  if (pfadInfo(repo, BASIS)?.isSymbolicLink()) throw fehler(BASIS, "Datei darf kein Symlink sein.");
  const dir = pfadInfo(repo, SETUP_D);
  if (!dir) return null;
  if (!dir.isDirectory()) throw fehler(SETUP_D, "reguläres Verzeichnis ohne Symlink erwartet.");

  const dateien = [];
  try {
    const ordner = opendirSync(join(repo, SETUP_D));
    try {
      for (let eintrag; (eintrag = ordner.readSync()) !== null;) {
        const { name } = eintrag;
        if (AUSNAHMEN.has(name) && eintrag.isFile()) continue;
        const datei = `${SETUP_D}/${name}`;
        if (!name.endsWith(".json")) throw fehler(datei, 'unerwarteter Eintrag (Endung ".json" erwartet).');
        if (!eintrag.isFile()) throw fehler(datei, "reguläre Datei ohne Symlink erwartet.");
        dateien.push(name);
        if (dateien.length > MAX_FRAGMENTS) throw fehler(SETUP_D, `höchstens ${MAX_FRAGMENTS} Fragmente erlaubt.`);
      }
    } finally { ordner.closeSync(); }
  } catch (e) {
    if (e.code) throw fehler(SETUP_D, "Verzeichnis nicht lesbar.");
    throw e;
  }
  if (!dateien.length) return null;
  dateien.sort();

  const budget = { bytes: MAX_BYTES };
  const { text: basisText, inhalt: basis } = lesen(repo, BASIS, budget);
  if (!objekt(basis) || (basis.checks !== undefined && !objekt(basis.checks))) {
    throw fehler(BASIS, 'JSON-Objekt mit optionalem "checks"-Objekt erwartet.');
  }
  jqPruefen(basisText, JSON.stringify(BASIS));
  const { checks: basisChecks = {}, ...rest } = basis;
  const checks = [];
  for (const [name, befehl] of geordneteChecks(basisText, basisChecks, BASIS)) {
    if (name && typeof befehl === "string" && befehl.length) checkTransportPruefen(name, befehl, BASIS);
    checks.push({ name, befehl, datei: BASIS });
  }
  for (const name of dateien) {
    const datei = `${SETUP_D}/${name}`;
    const { text, inhalt: fragment } = lesen(repo, datei, budget);
    if (!objekt(fragment)) throw fehler(datei, 'JSON-Objekt mit "checks" erwartet.');
    for (const schluessel of ["install", "preview"]) {
      if (Object.hasOwn(fragment, schluessel)) throw fehler(datei, `"${schluessel}" ist nur in ${BASIS} erlaubt.`);
    }
    if (!objekt(fragment.checks)) throw fehler(datei, '"checks"-Objekt erwartet.');
    jqPruefen(text, JSON.stringify(datei));
    for (const [check, befehl] of geordneteChecks(text, fragment.checks, datei)) {
      if (!check || typeof befehl !== "string" || !befehl.length) {
        throw fehler(datei, "Checks brauchen einen Namen und einen nicht leeren Befehl.");
      }
      checkTransportPruefen(check, befehl, datei);
      checks.push({ name: check, befehl, datei });
    }
  }
  // Direkt als JSON schreiben: Ein JS-Objekt würde numerische Namen vorziehen und die Dateireihenfolge verlieren.
  const eintraege = checkNamenAufloesen(checks).map(([name, befehl]) => `${JSON.stringify(name)}:${JSON.stringify(befehl)}`);
  const kopf = JSON.stringify(rest);
  const setup = `${kopf.slice(0, -1)}${kopf === "{}" ? "" : ","}"checks":{${eintraege.join(",")}}}`;
  // Die Einzelproben benennen die fehlerhafte Datei. Schlägt erst das Ergebnis
  // fehl, sind die Eingabedateien zusammen die Quelle der Diagnose.
  jqPruefen(setup, `Zusammengesetztes Setup (${[BASIS, ...dateien.map((name) => `${SETUP_D}/${name}`)].map(JSON.stringify).join(", ")})`);
  return setup;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const setup = mergeSetup(process.cwd());
    if (setup !== null) process.stdout.write(setup);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}
