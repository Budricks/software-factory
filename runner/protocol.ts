// Aufbewahrung des Claude-Protokolls (claude.jsonl) je Lauf in data/runs, neben dem Laufbericht.
// data/runs wird in den Verbesserungs-Lauf lesend eingebunden: Die Kopie ist deshalb geschwärzt, hat die Rechte 0600
// und ist begrenzt (Anzahl und Alter). Entfernt werden nur ältere Protokollkopien, nie Laufberichte oder andere Dateien.

import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { readJobFile } from "./jobfile.ts";

/** Endung der Protokollkopien. Nur Dateien mit dieser Endung räumt die Begrenzung weg. */
export const PROTOCOL_SUFFIX = ".protokoll.jsonl";
/** Größere Protokolle werden nur mit ihrem Ende aufbewahrt (ab der ersten vollständigen Zeile). */
export const PROTOCOL_MAX_BYTES = 50_000_000;

export type ProtocolRetention = { maxCount: number; maxAgeDays: number };
/** Vorgabe ohne Config-Schlüssel `protocolRetention`: höchstens 200 Kopien, höchstens 30 Tage alt. */
export const DEFAULT_PROTOCOL_RETENTION: ProtocolRetention = { maxCount: 200, maxAgeDays: 30 };

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Begrenzung aus der Config; fehlende oder ungültige Werte (keine positive Zahl) gelten mit der Vorgabe. */
export function protocolRetention(cfg?: { maxCount?: number; maxAgeDays?: number }): ProtocolRetention {
  return {
    maxCount: positive(cfg?.maxCount) && cfg.maxCount >= 1 ? Math.floor(cfg.maxCount) : DEFAULT_PROTOCOL_RETENTION.maxCount,
    maxAgeDays: positive(cfg?.maxAgeDays) ? cfg.maxAgeDays : DEFAULT_PROTOCOL_RETENTION.maxAgeDays,
  };
}

const MASK = "[Zugangsdaten entfernt]";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Formen, in denen ein Zugangswert in einer JSON-Zeilen-Datei stehen kann: roh, JSON-maskiert, mit \u-Maskierung. */
function forms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = json.replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return [...new Set([json, ascii, ascii.replace(/\\u([0-9a-f]{4})/g, (_, h) => "\\u" + h.toUpperCase()), value])];
}

/**
 * Schwärzt bekannte Zugangswerte (in allen Formen aus `forms`) und typische Token-Muster.
 * Ersetzt wird nur innerhalb von Zeichenketten-Inhalten, damit JSON-Zeilen gültig bleiben.
 */
export function redactProtocol(text: string, secrets: string[]): string {
  const values = [...new Set(secrets.map((s) => s.trim()).filter((s) => s.length >= 8))].flatMap(forms)
    .sort((a, b) => b.length - a.length);
  let out = text;
  if (values.length) out = out.replace(new RegExp(values.map(escapeRe).join("|"), "g"), MASK);
  return out
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, MASK)
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, MASK)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, MASK)
    .replace(/(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|GH_TOKEN|GITHUB_TOKEN)=[^\s"\\]+/g, "$1=[entfernt]")
    .replace(/\b(Bearer|token) [A-Za-z0-9._~+/=-]{16,}/gi, `$1 ${MASK}`);
}

/** Neue Datei mit Rechten 0600 anlegen; vorhandene Dateien (auch Links) werden nie überschrieben. Liefert false bei Namensgleichheit. */
function createPrivate(path: string, content: string): boolean {
  let fd: number;
  try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; throw e; }
  try {
    fchmodSync(fd, 0o600); // unabhängig von der umask
    const buf = Buffer.from(content, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally { closeSync(fd); }
  return true;
}

/** Entfernt ältere Protokollkopien über die Begrenzung hinaus. Nur normale Dateien mit PROTOCOL_SUFFIX. */
export function pruneProtocols(runsDir: string, retention: ProtocolRetention, now = Date.now()) {
  const copies: { path: string; name: string; mtime: number }[] = [];
  for (const name of readdirSync(runsDir)) {
    if (!name.endsWith(PROTOCOL_SUFFIX)) continue;
    const path = join(runsDir, name);
    try {
      const st = lstatSync(path);
      if (st.isFile()) copies.push({ path, name, mtime: st.mtimeMs });
    } catch {}
  }
  copies.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)); // neueste zuerst
  const oldest = now - retention.maxAgeDays * 86_400_000;
  copies.forEach((c, i) => {
    if (i >= retention.maxCount || c.mtime < oldest) rmSync(c.path, { force: true });
  });
}

/**
 * Legt eine geschwärzte Kopie von `<jobDir>/claude.jsonl` als `<runsDir>/<base>.protokoll.jsonl` ab (Rechte 0600) und begrenzt
 * danach die Zahl und das Alter der Kopien. Liefert den Pfad der Kopie oder null, wenn es kein Protokoll gibt.
 * Wirft bei Schreibfehlern; der Aufrufer fängt das ab, damit die Auswertung des Laufs weiterläuft.
 */
export function keepProtocol(o: { jobDir: string; runsDir: string; base: string; secrets: string[]; retention?: ProtocolRetention; now?: number }): string | null {
  let text = readJobFile(join(o.jobDir, "claude.jsonl"), PROTOCOL_MAX_BYTES);
  if (text === null) return null;
  if (Buffer.byteLength(text, "utf8") >= PROTOCOL_MAX_BYTES) text = text.slice(text.indexOf("\n") + 1); // angeschnittene erste Zeile
  const content = redactProtocol(text, o.secrets);
  const dir = o.runsDir;
  mkdirSync(dir, { recursive: true });
  let path = "";
  for (let i = 0; ; i++) {
    path = join(dir, `${o.base}${i ? `-${i}` : ""}${PROTOCOL_SUFFIX}`);
    if (createPrivate(path, content)) break;
  }
  pruneProtocols(dir, o.retention ?? DEFAULT_PROTOCOL_RETENTION, o.now);
  return path;
}
