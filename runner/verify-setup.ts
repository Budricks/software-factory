import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { istSetupBegleitdatei, MAX_BYTES, MAX_FRAGMENTS, verifyVorgaben } from "../image/setup-config.mjs";
import { istCommitSha } from "./verify.ts";

const objekt = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const istDatei = (e: Record<string, unknown>) => e.type === "blob" && (e.mode === "100644" || e.mode === "100755");
const istOrdner = (e: Record<string, unknown>) => e.type === "tree" && e.mode === "040000";

// Nur Git-Objekte des vom Runner ermittelten Remote-Commits, kein Checkout aus dem beschreibbaren Job-Ordner.
export async function gepushteVerifyVorgaben(repo: string, head: string, gh: (args: string[]) => Promise<string>): Promise<ReadonlyMap<string, string>> {
  async function api(pfad: string, quelle: string, max = 32 * 1024 * 1024): Promise<Record<string, unknown>> {
    try {
      const roh = await gh(["api", `repos/${repo}/git/${pfad}`]);
      if (Buffer.byteLength(roh) <= max) {
        const wert: unknown = JSON.parse(roh);
        if (objekt(wert)) return wert;
      }
    } catch {} // Keine rohen API-Fehler oder Dateiinhalte in den Issue-Kommentar übernehmen.
    throw new Error(`${quelle} nicht lesbar.`);
  }
  async function baum(e: unknown, quelle: string) {
    if (!objekt(e) || !istCommitSha(e.sha)) throw new Error(`${quelle}: fehlende oder ungültige Baum-SHA.`);
    const daten = await api(`trees/${e.sha}`, quelle);
    if (daten.truncated !== false || !Array.isArray(daten.tree)) throw new Error(`${quelle}: unvollständiger Git-Baum.`);
    const eintraege = new Map<string, Record<string, unknown>>();
    for (const eintrag of daten.tree) {
      if (!objekt(eintrag) || typeof eintrag.path !== "string" || !eintrag.path || eintrag.path === "." || eintrag.path === ".." ||
          /[/\0]/.test(eintrag.path) || eintraege.has(eintrag.path)) throw new Error(`${quelle}: ungültiger Git-Baumeintrag.`);
      eintraege.set(eintrag.path, eintrag);
    }
    return eintraege;
  }
  if (!istCommitSha(head)) throw new Error("Ungültige Commit-SHA.");
  const commit = await api(`commits/${head}`, "Git-Commit");
  const root = await baum(commit.tree, "Git-Wurzelverzeichnis");
  const factory = root.get(".factory");
  if (!factory) return new Map();
  if (!istOrdner(factory)) throw new Error(".factory: reguläres Verzeichnis ohne Symlink erwartet.");
  const eintraege = await baum(factory, ".factory");
  const basis = eintraege.get("setup.json");
  const setupD = eintraege.get("setup.d");
  const fragmente: [string, Record<string, unknown>][] = [];
  if (setupD) {
    if (!istOrdner(setupD)) throw new Error(".factory/setup.d: reguläres Verzeichnis ohne Symlink erwartet.");
    for (const [name, e] of await baum(setupD, ".factory/setup.d")) {
      const datei = `.factory/setup.d/${name}`;
      if (!istDatei(e)) throw new Error(`${JSON.stringify(datei)}: reguläre Datei ohne Symlink erwartet.`);
      if (istSetupBegleitdatei(name)) continue;
      if (!name.endsWith(".json")) throw new Error(`${JSON.stringify(datei)}: Endung ".json" erwartet.`);
      fragmente.push([datei, e]);
      if (fragmente.length > MAX_FRAGMENTS) throw new Error(`.factory/setup.d: höchstens ${MAX_FRAGMENTS} Fragmente erlaubt.`);
    }
  }
  if (!basis) throw new Error(".factory/setup.json fehlt.");
  // Gesamtbudget wie im Lader bei Fragmenten; auch den historischen Einzeldateipfad im Runner begrenzen.
  let budget = fragmente.length ? MAX_BYTES : 32 * 1024 * 1024;
  const tmp = mkdtempSync(join(tmpdir(), "factory-verify-setup-"));
  try {
    mkdirSync(join(tmp, ".factory"));
    if (fragmente.length) mkdirSync(join(tmp, ".factory/setup.d"));
    for (const [datei, e] of [[".factory/setup.json", basis] as const, ...fragmente]) {
      const quelle = JSON.stringify(datei);
      if (!istDatei(e) || !istCommitSha(e.sha) || typeof e.size !== "number" || !Number.isSafeInteger(e.size) || e.size < 0) {
        throw new Error(`${quelle}: regulärer Git-Blob ohne Symlink erwartet.`);
      }
      if (e.size > budget) throw new Error(`${quelle}: Größenbudget des Setups überschritten.`);
      const blob = await api(`blobs/${e.sha}`, quelle, 2 * e.size + 4096);
      if (blob.encoding !== "base64" || blob.size !== e.size || typeof blob.content !== "string") throw new Error(`${quelle}: ungültiger Git-Blob.`);
      const base64 = blob.content.replace(/\r?\n/g, "");
      const bytes = Buffer.from(base64, "base64");
      if (bytes.length !== e.size || bytes.toString("base64") !== base64) throw new Error(`${quelle}: ungültiger Git-Blob.`);
      budget -= bytes.length;
      try { writeFileSync(join(tmp, datei), bytes, { flag: "wx" }); }
      catch { throw new Error(`${quelle}: temporäre Setup-Datei nicht schreibbar.`); }
    }
    return verifyVorgaben(tmp);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
