// Anbietervertrag: Wie ein Agent-Lauf eines Anbieters gestartet und ausgewertet wird.
// Der Runner kennt nur diesen Vertrag; was anbieterspezifisch ist (Zugang, Modell, Ergebnisdateien), steckt im Adapter.
// Claude ist die erste Implementierung, OpenAI die zweite (Arbeiter im Job-Image). Beschreibung: docs/providers.md

import { limitsEnv, validateOpenaiLimits } from "./limits.ts";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJobFile } from "./jobfile.ts";
import type { Config } from "./main.ts";
import { fromClaudeUsage, fromWorkerUsage, type Usage } from "./usage.ts";

import { MODEL_ALIAS, simulationEndpoint } from "../image/selfhosted/profile.ts";

export type ProviderId = "claude" | "openai" | "selfhosted";

/** Auswahl für einen Lauf. Ohne Angabe gilt Claude mit dem Modell aus der Config. */
export type ProviderSelection = { provider: ProviderId; model?: string; endpoint?: string };
export const DEFAULT_SELECTION: ProviderSelection = { provider: "claude" };

/** Verbrauch eines Laufs, normalisiert (Zählweise siehe usage.ts). Was der Anbieter nicht meldet, ist null (unbekannt), nie 0. */
export type { Usage };

/**
 * Grobe Fehlerart eines vom Anbieter gemeldeten Fehlers.
 * `budget` = Guthaben/Kontingent erschöpft → der Runner pausiert den Auftrag (runner/pause.ts) statt ihn als fehlgeschlagen zu markieren.
 * `request` = ungültige Anfrage (nicht wiederholbar). Klassen des OpenAI-Arbeiters: image/openai-worker/errors.ts.
 */
export type ErrorKind = "access" | "budget" | "model" | "request" | "rate_limit" | "api" | "timeout" | "other";
const ERROR_KINDS: string[] = ["access", "budget", "model", "request", "rate_limit", "api", "timeout", "other"] satisfies ErrorKind[];

/** Einheitliches Ergebnis eines beendeten Laufs, unabhängig vom Anbieter. Unbekannt = null. */
export type RunResult = {
  /** Der Anbieter selbst meldet einen Fehler (zusätzlich zum Exit-Code des Containers) */
  isError: boolean;
  /** Abschlusstext des Agenten (ungeschwärzt; der Runner schwärzt vor jeder Veröffentlichung) */
  resultText: string | null;
  turns: number | null;
  durationMs: number | null;
  usage: Usage | null;
  /** false: usage ist nur eine Untergrenze (ein Teil des Laufs ohne Verbrauchsangabe). Fehlt: vollständig, sofern usage bekannt */
  usageComplete?: boolean;
  /** Nur ein tatsächlich gemeldeter Betrag, nie geschätzt */
  costUsd: number | null;
  /** Modell laut Anbieter (kann vom gewünschten abweichen) */
  reportedModel: string | null;
  errorKind?: ErrorKind;
  /** Ende der Fehlerausgabe des Laufs (ungeschwärzt) */
  errTail: string;
};

/** Was ein Lauf beim Container-Start bekommt. */
export type ContainerEnv = {
  /** Wert für MODEL im Container */
  model: string;
  /** Operanden für `-e`. Geheime Werte nur als NAME (Wert kommt aus der Prozessumgebung von docker), nie NAME=Wert. */
  env: string[];
  /** Zusätzliche `docker run`-Argumente (z. B. Nutzer, Capabilities) */
  args: string[];
  /** Zusätzliche Werte für die Prozessumgebung des docker-Aufrufs (z. B. ein aus einer Datei gelesener Schlüssel) */
  processEnv: Record<string, string>;
};

export type Env = Record<string, string | undefined>;

export type Provider = {
  id: ProviderId;
  /** Name in Meldungen, z. B. „Claude Code wurde mit einem Fehler beendet“ */
  label: string;
  /** Benötigter Zugang (Namen der Umgebungsvariablen bzw. Dateien), für Doku und Meldungen */
  requiredAccess: string[];
  /** Prüft den Zugang vor dem Start. null = in Ordnung, sonst die Fehlermeldung. */
  checkAccess(env: Env, cfg?: Config): string | null;
  containerEnv(cfg: Config, sel: ProviderSelection, env?: Env): ContainerEnv;
  readResult(jobDir: string): RunResult;
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const claude: Provider = {
  id: "claude",
  label: "Claude Code",
  requiredAccess: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  checkAccess: (env) =>
    env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY ? null : "Weder CLAUDE_CODE_OAUTH_TOKEN noch ANTHROPIC_API_KEY gesetzt",
  containerEnv: (cfg, sel, env = process.env) => ({
    model: sel.model ?? cfg.model,
    // Bei beiden Login-Arten gewinnt das OAuth-Token (wie bisher)
    env: [env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY"],
    args: [],
    processEnv: {},
  }),
  readResult(jobDir) {
    // Alle Claude-Aufrufe eines Laufs landen in claude.jsonl, die letzte Zeile ist das Ergebnis
    let r: any = {};
    const tail = readJobFile(join(jobDir, "claude.jsonl"), 500_000) ?? "";
    try { r = JSON.parse(tail.trim().split("\n").pop() ?? "") ?? {}; } catch {}
    const isError = !!r.is_error;
    return {
      isError,
      resultText: typeof r.result === "string" ? r.result : null,
      turns: num(r.num_turns),
      durationMs: num(r.duration_ms),
      costUsd: num(r.total_cost_usd),
      usage: fromClaudeUsage(r.usage),
      reportedModel: r.modelUsage && typeof r.modelUsage === "object" ? Object.keys(r.modelUsage)[0] ?? null : null,
      ...(isError ? { errorKind: "other" as const } : {}),
      errTail: readJobFile(join(jobDir, "claude.err"), 1500) ?? "",
    };
  },
};

/** Ablageort des OpenAI-Schlüssels, falls die Config `openaiKeyFile` nicht setzt. */
export const DEFAULT_OPENAI_KEY_FILE = "/etc/software-factory/openai.key";
export const openaiKeyFile = (cfg?: Config) => cfg?.openaiKeyFile || DEFAULT_OPENAI_KEY_FILE;

/**
 * Liest den OpenAI-Schlüssel aus der Zugangsdatei. Verlangt eine normale Datei (kein Symlink), Rechte höchstens 0600
 * und einen nicht leeren Inhalt. Liefert den Schlüssel (erste Zeile, ohne Leerraum) oder die Fehlermeldung.
 */
export function readOpenaiKey(cfg?: Config): { key: string } | { error: string } {
  const file = openaiKeyFile(cfg);
  let fd: number;
  try {
    if (lstatSync(file).isSymbolicLink()) return { error: `OpenAI-Zugangsdatei ${file} ist ein Symlink. Erwartet: eine normale Datei mit Rechten 0600.` };
    // O_NOFOLLOW + fstat: geprüft wird genau die Datei, die gelesen wird
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { error: `OpenAI-Zugangsdatei ${file} fehlt oder ist nicht lesbar (Config: openaiKeyFile).` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: `OpenAI-Zugangsdatei ${file} ist keine normale Datei.` };
    const mode = st.mode & 0o777;
    if (mode & 0o177) {
      return { error: `OpenAI-Zugangsdatei ${file}: Rechte ${mode.toString(8).padStart(4, "0")} sind zu offen. Erlaubt ist höchstens 0600 (chmod 600 ${file}).` };
    }
    const key = readFileSync(fd, "utf8").split(/\r?\n/)[0].trim();
    if (!key) return { error: `OpenAI-Zugangsdatei ${file} ist leer.` };
    return { key };
  } finally {
    closeSync(fd);
  }
}

// OpenAI: Der Runner liest den Schlüssel aus der Zugangsdatei und gibt ihn nur über die Prozessumgebung des docker-Aufrufs weiter.
// Der Container startet als root mit minimalen Capabilities, damit der Entrypoint alles außer dem API-Prozess als pwuser
// ausführen kann (Zugangstrennung, docs/providers.md). Kein Claude-Zugang im OpenAI-Container.
const openai: Provider = {
  id: "openai",
  label: "OpenAI-Arbeiter",
  requiredAccess: ["openaiKeyFile"],
  checkAccess(_env, cfg) {
    const r = readOpenaiKey(cfg);
    return "error" in r ? r.error : null;
  },
  containerEnv(cfg, sel) {
    const r = readOpenaiKey(cfg);
    if ("error" in r) throw new Error(r.error);
    const limitsError = validateOpenaiLimits(cfg.openai?.limits, cfg.jobTimeoutMinutes);
    if (limitsError) throw new Error(limitsError);
    const limits = limitsEnv(cfg.openai?.limits);
    return {
      model: sel.model ?? cfg.openai?.defaultModel ?? "",
      env: ["OPENAI_API_KEY"],
      // SETUID/SETGID: Wechsel zu pwuser (setpriv, seteuid im Arbeiter). KILL: Der Arbeiter (root) beendet bei Zeitüberschreitung
      // die Prozessgruppe eines Werkzeugs, das als pwuser läuft (ohne KILL verweigert der Kernel das Signal an eine fremde UID).
      // Kein CHOWN/DAC_OVERRIDE/FOWNER: alles, was in /work schreibt, läuft als pwuser. no-new-privileges verträgt sich damit
      // (Rechte werden nur abgegeben, nie per execve gewonnen; setpriv setzt no_new_privs für die Werkzeuge ohnehin selbst).
      args: ["--user", "0:0", "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL", "--security-opt", "no-new-privileges",
        // Grenzen des Arbeiters (nicht geheim, validierte Ganzzahlen); der Entrypoint übersetzt sie mit jq in --max-*-Optionen
        ...(limits ? ["-e", `OPENAI_LIMITS=${limits}`] : [])],
      processEnv: { OPENAI_API_KEY: r.key },
    };
  },
  readResult(jobDir) {
    // Der Arbeiter schreibt sein Ergebnis nach openai-result.json (image/openai-worker/worker.ts); fehlt die Datei
    // oder ist sie kaputt, ist alles unbekannt und nur die Fehlerausgabe (openai.err) bleibt.
    const err = readJobFile(join(jobDir, "openai.err"), 1500) ?? "";
    let r: any = null;
    try { r = JSON.parse(readJobFile(join(jobDir, "openai-result.json"), 200_000) ?? ""); } catch {}
    if (!r || typeof r !== "object") {
      return { isError: false, resultText: null, turns: null, durationMs: null, usage: null, costUsd: null, reportedModel: null, errTail: err };
    }
    const isError = r.isError === true;
    const workerTail = typeof r.errTail === "string" ? r.errTail : "";
    return {
      isError,
      resultText: typeof r.resultText === "string" ? r.resultText : null,
      turns: num(r.turns),
      durationMs: num(r.durationMs),
      usage: fromWorkerUsage(r.usage),
      ...(r.usageComplete === false ? { usageComplete: false } : {}),
      costUsd: null, // Die Responses API meldet keine Kosten; Schätzungen stehen getrennt (usage.ts, estimateCost)
      reportedModel: typeof r.reportedModel === "string" ? r.reportedModel : null,
      ...(isError ? { errorKind: ERROR_KINDS.includes(r.errorKind) ? r.errorKind as ErrorKind : "other" as const } : {}),
      errTail: [err, workerTail].filter(Boolean).join("\n").slice(-1500),
    };
  },
};

const selfhosted: Provider = {
  id: "selfhosted", label: "Selfhosting-Arbeiter (Simulation)", requiredAccess: [],
  checkAccess(_env, cfg) {
    try { simulationEndpoint(cfg?.selfhosted); return null; } catch (e) { return (e as Error).message; }
  },
  containerEnv(cfg, sel) {
    const endpoint = simulationEndpoint(cfg.selfhosted);
    if (sel.model !== MODEL_ALIAS || sel.endpoint !== endpoint) throw new Error("Selfhosting-Modell oder festgehaltener Endpoint nicht freigegeben.");
    return { model: MODEL_ALIAS, env: [], processEnv: {}, args: ["--user", "0:0", "--cap-drop", "ALL",
      "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL", "--security-opt", "no-new-privileges", "-e", `SELFHOSTED_ENDPOINT=${endpoint}`] };
  },
  readResult: openai.readResult, // Gemeinsames Worker-Ergebnisformat und gleiche Dateinamen; kein Responses-Aufruf.
};

const PROVIDERS: Record<ProviderId, Provider> = { claude, openai, selfhosted };

export const isProviderId = (v: string): v is ProviderId => v === "claude" || v === "openai" || v === "selfhosted";

/** Anbieter aus einer gespeicherten Angabe (z. B. Container-Label). Fehlt sie, ist es Claude; ein unbekannter Wert ist ein Fehler. */
export function providerOf(labels: { [k: string]: unknown } | undefined): ProviderId {
  const v = labels?.["sf.provider"];
  if (v === undefined || v === null) return "claude";
  if (typeof v !== "string" || !isProviderId(v)) throw new Error(`Unbekannter Anbieter im Label sf.provider: ${JSON.stringify(v)}`);
  return v;
}

export function getProvider(id: ProviderId | undefined): Provider {
  const p = PROVIDERS[id ?? "claude"];
  if (!p) throw new Error(`Anbieter ${id} ist in diesem Runner nicht angebunden.`);
  return p;
}
