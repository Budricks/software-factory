// Werkzeuge für das Modell (Function Calling). Alle Pfade relativ zum Arbeitsbereich; alles außerhalb wird abgelehnt
// (auch über Symlinks). Fehler werden als Text an das Modell zurückgegeben, nie geworfen.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandExecutor } from "./exec.ts";

export type ToolContext = {
  workDir: string;
  exec: CommandExecutor;
  toolEnv: Record<string, string>;
  toolTimeoutMs: number;
  maxOutputChars: number;
  /** Rechte-Naht: Dateiwerkzeuge laufen hierin (im Job als Werkzeugnutzer, #9). Befehle nicht – die wechseln über den Wrapper. */
  asUser?: <T>(fn: () => T) => T;
};

/** Werkzeugdefinitionen im Format der Responses API (`tools: [{ type: "function", ... }]`). */
export const TOOL_DEFINITIONS = [
  {
    type: "function", name: "list_files", strict: true,
    description: "Listet Dateien und Ordner in einem Verzeichnis des Arbeitsbereichs (nicht rekursiv; Ordner enden mit /).",
    parameters: { type: "object", properties: { path: { type: "string", description: "Relativer Pfad, '.' für die Wurzel" } }, required: ["path"], additionalProperties: false },
  },
  {
    type: "function", name: "read_file", strict: true,
    description: "Liest eine Textdatei aus dem Arbeitsbereich.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
  },
  {
    type: "function", name: "write_file", strict: true,
    description: "Legt eine Datei im Arbeitsbereich an oder überschreibt sie vollständig (Ordner werden angelegt).",
    parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
  },
  {
    type: "function", name: "edit_file", strict: true,
    description: "Ersetzt in einer Datei genau ein Vorkommen von old_string durch new_string. old_string muss eindeutig sein.",
    parameters: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["path", "old_string", "new_string"], additionalProperties: false },
  },
  {
    type: "function", name: "run_command", strict: true,
    description: "Führt einen Shell-Befehl (bash -c) im Arbeitsbereich aus, z. B. Tests, git, gh, factory-report, factory-verify. Liefert Exit-Code, stdout und stderr.",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
  },
] as const;

class ToolError extends Error {}

/** Löst einen Modell-Pfad im Arbeitsbereich auf; wirft ToolError bei allem außerhalb (auch über Symlinks). */
export function resolveInWorkspace(workDir: string, p: unknown): string {
  if (typeof p !== "string" || p === "") throw new ToolError("Pfad fehlt");
  if (p.includes("\0")) throw new ToolError("ungültiger Pfad");
  const root = realpathSync(workDir);
  const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const inside = (x: string) => x === root || x.startsWith(root + sep);
  if (!inside(abs)) throw new ToolError(`Pfad außerhalb des Arbeitsbereichs abgelehnt: ${p}`);
  // Längsten existierenden Vorfahren real auflösen (fängt Symlinks nach draußen ab)
  let probe = abs;
  while (!existsSync(probe) && probe !== root) probe = dirname(probe);
  const real = realpathSync(probe);
  if (!inside(real)) throw new ToolError(`Pfad außerhalb des Arbeitsbereichs abgelehnt: ${p}`);
  return join(real, relative(probe, abs));
}

/** Kürzt Text auf `max` Zeichen (Anfang + Ende bleiben) und fügt einen deutlichen Hinweis ein. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const note = `\n[… Ausgabe gekürzt: ${text.length - max} von ${text.length} Zeichen ausgelassen …]\n`;
  const keep = Math.max(0, max - note.length);
  const head = Math.ceil(keep * 0.6);
  return text.slice(0, head) + note + text.slice(text.length - (keep - head));
}

const str = (args: any, k: string): string => {
  if (typeof args?.[k] !== "string") throw new ToolError(`Argument '${k}' fehlt oder ist kein Text`);
  return args[k];
};

/** Führt einen Werkzeugaufruf aus. Liefert immer Text für `function_call_output` und ob es ein Fehler war. */
export async function executeTool(name: string, rawArgs: string, ctx: ToolContext): Promise<{ output: string; ok: boolean }> {
  try {
    let args: any;
    try { args = JSON.parse(rawArgs || "{}"); } catch { throw new ToolError("Argumente sind kein gültiges JSON"); }
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new ToolError("Argumente müssen ein JSON-Objekt sein");
    const out = await dispatch(name, args, ctx);
    return { output: truncate(out.text, ctx.maxOutputChars), ok: out.ok };
  } catch (e) {
    const msg = e instanceof ToolError ? e.message : `interner Fehler: ${(e as Error)?.message ?? e}`;
    return { output: truncate(`FEHLER (${name}): ${msg}`, ctx.maxOutputChars), ok: false };
  }
}

async function dispatch(name: string, args: any, ctx: ToolContext): Promise<{ text: string; ok: boolean }> {
  if (name === "run_command") return runCommand(args, ctx);
  return (ctx.asUser ?? ((fn) => fn()))(() => fileTool(name, args, ctx));
}

async function runCommand(args: any, ctx: ToolContext): Promise<{ text: string; ok: boolean }> {
  const command = str(args, "command");
  const r = await ctx.exec({
    argv: ["bash", "-c", command], cwd: realpathSync(ctx.workDir), env: ctx.toolEnv,
    timeoutMs: ctx.toolTimeoutMs, maxOutputBytes: Math.max(ctx.maxOutputChars * 4, 64 * 1024),
  });
  const head = r.timedOut
    ? `ZEITLIMIT: Befehl nach ${ctx.toolTimeoutMs} ms abgebrochen`
    : `exit_code: ${r.exitCode ?? "keiner"}${r.signal ? ` (Signal ${r.signal})` : ""}`;
  return { text: `${head}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`, ok: !r.timedOut && r.exitCode === 0 };
}

/** Dateiwerkzeuge – vollständig synchron, damit sie komplett innerhalb von asUser laufen. */
function fileTool(name: string, args: any, ctx: ToolContext): { text: string; ok: boolean } {
  switch (name) {
    case "list_files": {
      const p = resolveInWorkspace(ctx.workDir, args.path ?? ".");
      if (!existsSync(p) || !lstatSync(p).isDirectory()) throw new ToolError(`kein Verzeichnis: ${args.path}`);
      const entries = readdirSync(p, { withFileTypes: true }).map((e) => e.name + (e.isDirectory() ? "/" : "")).sort();
      return { text: entries.join("\n") || "(leer)", ok: true };
    }
    case "read_file": {
      const p = resolveInWorkspace(ctx.workDir, str(args, "path"));
      if (!existsSync(p) || !lstatSync(p).isFile()) throw new ToolError(`keine Datei: ${args.path}`);
      return { text: readFileSync(p, "utf8"), ok: true };
    }
    case "write_file": {
      const p = resolveInWorkspace(ctx.workDir, str(args, "path"));
      const content = str(args, "content");
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
      return { text: `geschrieben: ${args.path} (${Buffer.byteLength(content)} Bytes)`, ok: true };
    }
    case "edit_file": {
      const p = resolveInWorkspace(ctx.workDir, str(args, "path"));
      const oldS = str(args, "old_string"), newS = str(args, "new_string");
      if (!existsSync(p) || !lstatSync(p).isFile()) throw new ToolError(`keine Datei: ${args.path}`);
      if (oldS === "") throw new ToolError("old_string darf nicht leer sein");
      const cur = readFileSync(p, "utf8");
      const n = cur.split(oldS).length - 1;
      if (n !== 1) throw new ToolError(`old_string kommt ${n}-mal vor, erwartet genau einmal`);
      writeFileSync(p, cur.replace(oldS, () => newS));
      return { text: `geändert: ${args.path}`, ok: true };
    }
    default:
      throw new ToolError(`unbekanntes Werkzeug '${name}'. Verfügbar: ${TOOL_DEFINITIONS.map((t) => t.name).join(", ")}`);
  }
}
