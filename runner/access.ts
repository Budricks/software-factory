// Geordnete Zugänge und gemeinsame Erschöpfungsmarken. Keine Zugangswerte im Zustand.
import { appendFileSync, constants, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ProviderId } from "./provider.ts";

import { EXTRA_ID, extraParallelism, validateExtra, type ExtraConfig, type ExtraEntry } from "./extra.ts";

export type AccessEntry = ExtraEntry | { extra?: never; id: string; provider: ProviderId } & (
  { keyFile: string; oauthTokenFile?: never } | { provider: "claude"; oauthTokenFile: string; keyFile?: never }
);
export type AccessConfig = { extra?: ExtraConfig; cascade?: AccessEntry[]; stateFile?: string };
type Options = { dataDir: string; access?: AccessConfig };
export type Exhaustion = "budget" | "limit";
export type AccessMark = { reason: Exhaustion; markedAt: number; resetAt?: number };
export const ACCESS_MARK = "<!-- software-factory:access -->";
const validPath = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");

const defaultMarksPath = (dataDir: string) => join(dataDir, "state", "access.jsonl");

export function accessCascade(cfg: { dataDir?: string; access?: { extra?: ExtraConfig; cascade?: unknown; stateFile?: unknown } }): AccessEntry[] | undefined {
  extraParallelism(cfg.access?.extra?.maxParallel);
  validateExtra(cfg.access?.extra);
  const entries = cfg.access?.cascade;
  if (entries === undefined) return undefined;
  if (!Array.isArray(entries) || !entries.length) throw new Error("access.cascade muss eine nicht leere Liste sein.");
  if (cfg.access?.stateFile !== undefined && !validPath(cfg.access.stateFile)) throw new Error("access.stateFile muss ein Dateipfad sein.");
  const statePath = resolve(cfg.access?.stateFile as string | undefined ?? defaultMarksPath(cfg.dataDir ?? "/var/lib/software-factory"));
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const [i, e] of entries.entries()) {
    const key = e?.keyFile;
    const oauth = e?.oauthTokenFile;
    if (!e || e.id === EXTRA_ID || e.extra !== undefined || typeof e.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(e.id) || ids.has(e.id)
      || (e.provider !== "claude" && e.provider !== "openai")
      || !(validPath(key) && oauth === undefined || validPath(oauth) && key === undefined && e.provider === "claude")) {
      throw new Error(`access.cascade[${i}]: erwartet eindeutige id, provider (claude/openai) und genau einen Dateipfad (OAuth nur für Claude).`);
    }
    const path = resolve(key ?? oauth);
    if (paths.has(path)) throw new Error(`access.cascade[${i}]: Zugangsdatei ist bereits einem anderen Zugang zugeordnet.`);
    if (path === statePath) {
      throw new Error(`access.cascade[${i}]: Zugangsdatei und Zustandsdatei müssen getrennt sein.`);
    }
    ids.add(e.id);
    paths.add(path);
  }
  if (cfg.access?.extra?.enabled !== true) return entries;
  const after = entries.findIndex(e => e.id === "anthropic-key-1" && e.provider === "claude");
  if (after < 0) return entries;
  return [...entries.slice(0, after + 1), { id: EXTRA_ID, provider: "openai", extra: true }, ...entries.slice(after + 1)];
}

const marksPath = (cfg: Options) => cfg.access?.stateFile ?? defaultMarksPath(cfg.dataDir);

/** Nur aktive Marken. Ein Budget bleibt auch bei einem späteren Limit (z. B. aus einem parallelen Lauf) bestehen. */
export function accessMarks(cfg: Options, now = Date.now()): Map<string, AccessMark> {
  return readMarks(cfg, now).marks;
}

function readMarks(cfg: Options, now: number, ticket?: string) {
  const marks = new Map<string, AccessMark>();
  let recorded = false;
  let text: string;
  try { text = readFileSync(marksPath(cfg), { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { marks, recorded }; throw e; }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let event: unknown;
    try { event = JSON.parse(line); } catch { /* Keine Dateiinhalte in Fehlermeldungen ausgeben. */ }
    if (!event || typeof event !== "object") throw new Error("Ungültige Zeile in der Zustandsdatei der Zugangs-Kaskade.");
    const { id, reason, markedAt, resetAt, ticket: run } = event as {
      id: string; reason: Exhaustion | null; markedAt: number; resetAt?: number; ticket?: string;
    };
    if (typeof id !== "string" || !Number.isFinite(markedAt)
      || (reason !== null && reason !== "budget" && (reason !== "limit" || !Number.isFinite(resetAt)))) {
      throw new Error("Ungültige Zeile in der Zustandsdatei der Zugangs-Kaskade.");
    }
    if (ticket && run === ticket && id === EXTRA_ID && reason === "limit") recorded = true;
    if (reason === null) marks.delete(id);
    else if (reason === "budget") marks.set(id, { reason, markedAt });
    else {
      const previous = marks.get(id);
      if (previous?.reason === "budget") continue;
      // Parallele Antworten können in anderer Reihenfolge eintreffen als die zugehörigen Limits.
      if (id === EXTRA_ID && previous?.resetAt !== undefined && previous.resetAt >= resetAt!) continue;
      marks.set(id, { reason, markedAt, resetAt });
    }
  }
  for (const [id, mark] of marks) if (mark.resetAt !== undefined && mark.resetAt <= now) marks.delete(id);
  return { marks, recorded };
}

/** Append statt Read/Modify/Write: manuelle und automatische Änderungen überschreiben einander nicht. */
export function markAccess(cfg: Options, id: string, reason: Exhaustion | null, markedAt = Date.now(), resetAt?: number, ticket?: string) {
  if (!accessCascade(cfg)?.some((e) => e.id === id)) throw new Error("Unbekannter Zugang in access.cascade.");
  // Sofortmeldung und spätere Auswertung desselben Laufs dürfen eine manuelle Freigabe nicht überholen.
  if (ticket && id === EXTRA_ID && reason === "limit" && readMarks(cfg, markedAt, ticket).recorded) return;
  const file = marksPath(cfg);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ id, reason, markedAt, ticket,
    ...(reason === "limit" ? { resetAt: resetAt ?? markedAt + 86_400_000 } : {}),
  }) + "\n", { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode: 0o600 });
}

export function chooseAccess(cascade: AccessEntry[], marks: Map<string, AccessMark>, preferred?: AccessEntry) {
  const ordered = preferred && cascade.includes(preferred) ? [preferred, ...cascade.filter((e) => e.id !== preferred.id)] : cascade;
  const skipped: { id: string; reason: Exhaustion }[] = [];
  for (const entry of ordered) {
    const mark = marks.get(entry.id);
    if (!mark) return { entry, skipped };
    skipped.push({ id: entry.id, reason: mark.reason });
  }
  return { entry: undefined, skipped };
}

export const exhaustionText = (reason: Exhaustion) => reason === "budget" ? "Guthaben erschöpft" : "Nutzungslimit erreicht";
