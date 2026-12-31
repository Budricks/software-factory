// Anbietervertrag: Wie ein Agent-Lauf eines Anbieters gestartet und ausgewertet wird.
// Der Runner kennt nur diesen Vertrag; was anbieterspezifisch ist (Zugang, Modell, Ergebnisdateien), steckt im Adapter.
// Claude ist die erste Implementierung, OpenAI die zweite (Arbeiter im Job-Image). Beschreibung: docs/providers.md

import { limitsEnv, validateOpenaiLimits } from "./limits.ts";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isModelName, isExtra } from "./extra.ts";
import type { AccessEntry } from "./access.ts";
import { readJobFile, scanJobFileLines } from "./jobfile.ts";
import type { Config } from "./main.ts";
import { fromClaudeModelUsage, fromClaudeUsage, fromWorkerUsage, type Usage } from "./usage.ts";

export type ProviderId = "claude" | "openai";

/** Auswahl für einen Lauf. Ohne Angabe gilt Claude mit dem Modell aus der Config. */
export type ProviderSelection = { provider: ProviderId; model?: string };
export const DEFAULT_SELECTION: ProviderSelection = { provider: "claude" };

/** Verbrauch eines Laufs, normalisiert (Zählweise siehe usage.ts). Was der Anbieter nicht meldet, ist null (unbekannt), nie 0. */
export type { Usage };

/**
 * Grobe Fehlerart eines vom Anbieter gemeldeten Fehlers.
 * `budget` = Guthaben/Kontingent erschöpft → der Runner pausiert den Auftrag (runner/pause.ts) statt ihn als fehlgeschlagen zu markieren.
 * `request` = ungültige Anfrage (nicht wiederholbar). Klassen des OpenAI-Arbeiters: image/openai-worker/errors.ts.
 */
const ERROR_KINDS = ["access", "budget", "model", "request", "rate_limit", "api", "timeout", "other",
  "storage", "network", "process", "output", "isolation", "worker", "runner"] as const;
export type ErrorKind = typeof ERROR_KINDS[number] | "limit";

/** Einheitliches Ergebnis eines beendeten Laufs, unabhängig vom Anbieter. Unbekannt = null. */
export type RunResult = {
  /** Der Anbieter selbst meldet einen Fehler (zusätzlich zum Exit-Code des Containers) */
  isError: boolean;
  /** Abschlusstext des Agenten (ungeschwärzt; der Runner schwärzt vor jeder Veröffentlichung) */
  resultText: string | null;
  /** Schrittzahl laut Anbieter; bei Claude die Summe von num_turns über alle Runden (Ergebniszeilen) aller Schritte (#90) */
  turns: number | null;
  /** CLI-Dauer laut Anbieter (nicht die Wanduhr); bei Claude die Summe von duration_ms über alle Runden aller Schritte (#90) */
  durationMs: number | null;
  /** false: turns bzw. durationMs sind nur eine Untergrenze oder unbekannt (#90). Fehlt: vollständig, sofern bekannt */
  cliComplete?: boolean;
  /**
   * Aufteilung der Wanduhr laut Gesamtzeile des Entrypoints (#113): Summe der Schritt-Wanduhren (steps_wall_ms), Wartezeit
   * zwischen Runden (wait_ms) und höchste Rundenzahl eines Schritts. Fehlt (bzw. null): unbekannt, etwa ohne Gesamtzeile.
   */
  stepsWallMs?: number | null;
  waitMs?: number | null;
  maxRounds?: number | null;
  usage: Usage | null;
  /** false: usage ist nur eine Untergrenze (ein Teil des Laufs ohne Verbrauchsangabe). Fehlt: vollständig, sofern usage bekannt */
  usageComplete?: boolean;
  /**
   * Bau-Schritte (Workflow pocock), die keinen vollständigen Verbrauch gemeldet haben: nur Schrittname und fehlende Feldnamen,
   * nie Inhalte. Fehlt: keine Lücke bekannt. Ist die Liste nicht leer, ist usageComplete false.
   */
  usageGaps?: UsageGap[];
  /** Nur ein tatsächlich gemeldeter Betrag, nie geschätzt */
  costUsd: number | null;
  /**
   * false: costUsd ist nur eine Untergrenze (#89): Ein Schritt hat keine Kosten geliefert, unlesbare Zeilen wurden übersprungen
   * oder die Gesamtzeile fehlt (Zeitlimit-Abbruch). Fehlt: vollständig, sofern costUsd bekannt.
   */
  costComplete?: boolean;
  /** Modell laut Anbieter (kann vom gewünschten abweichen) */
  reportedModel: string | null;
  errorKind?: ErrorKind;
  /** Gemeldete Reset-Zeit als Unixzeit in Millisekunden. */
  resetAt?: number;
  /** Ende der Fehlerausgabe des Laufs (ungeschwärzt) */
  errTail: string;
};

/** Ein Bau-Schritt ohne vollständige Verbrauchsangabe. */
export type UsageGap = { step: string; missing: string[] };

// Nur bekannte Schritt- und Feldnamen aus der Gesamtzeile des Entrypoints übernehmen: claude.jsonl liegt im Job-Ordner,
// alles andere (z. B. Ergebnistexte in einer manipulierten Zeile) gelangt so nie in Laufbericht oder Metriken.
// „aufruf“ = Einzelaufruf (Prüfung, Abnahme, Läufe außerhalb des Bau-Workflows), „protokoll“ = unlesbare Zeilen am Ende
// von claude.jsonl, die der Runner selbst übersprungen hat (#88), siehe readResult.
// „abgebrochen“ = angefangener Schritt ohne Schrittzeile, wenn die Gesamtzeile fehlt (Zeitlimit-Abbruch, #89).
const GAP_STEPS = ["to-tickets", "implement-spec", "implement", "finish", "aufruf", "protokoll", "abgebrochen"];
// Tokens je Schritt kommen aus modelUsage (Änderungswunsch #50); die usage-Namen stammen aus Gesamtzeilen älterer Stände.
// „unreadableLines“: Im Schritt wurden Zeilen übersprungen, die kein JSON-Objekt waren (#88).
// „truncated“: Nicht alles gelesen (Datei größer als STEP_SCAN_BYTES bzw. eine Zeile länger als die Zeilengrenze); gekürzt, nicht unlesbar.
const GAP_FIELDS = ["result", "modelUsage", "modelUsage.inputTokens", "modelUsage.outputTokens", "modelUsage.cacheReadInputTokens",
  "modelUsage.cacheCreationInputTokens", "usage", "usage.input_tokens", "usage.output_tokens", "usage.cache_read_input_tokens",
  "usage.cache_creation_input_tokens", "unreadableLines", "truncated"];

function usageGaps(raw: unknown): UsageGap[] | undefined {
  if (!Array.isArray(raw)) return;
  const gaps: UsageGap[] = [];
  for (const g of raw) {
    const step = g && typeof g === "object" && GAP_STEPS.includes(g.step) ? g.step as string : "unbekannt";
    const fields: unknown[] = g && typeof g === "object" && Array.isArray(g.missing) ? g.missing : [];
    const missing = [...new Set(fields.map((f) => (typeof f === "string" && GAP_FIELDS.includes(f) ? f : "unbekannt")))];
    gaps.push({ step, missing: missing.length ? missing : ["unbekannt"] });
  }
  return gaps;
}

/**
 * Höchstens so viel liest der Runner von claude.jsonl, wenn die Gesamtzeile fehlt (#89) und er die Schrittzeilen selbst
 * summiert. Sonst reicht das Ende der Datei (500 KB); hier liegt die erste Schrittzeile aber oft Megabytes davor.
 * Gelesen wird zeilenweise in Blöcken von 1 MB (scanJobFileLines), nie die ganze Datei auf einmal im Speicher.
 */
export const STEP_SCAN_BYTES = 256_000_000;
/** Kennzeichen einer Schrittzeile; nur Zeilen damit werden beim Suchen überhaupt dekodiert und geparst */
const STEP_MARK = '"factory-step"';

/** Gelesenes Ende von claude.jsonl im Normalfall (die Gesamtzeile ist die letzte Zeile) */
const TAIL_BYTES = 500_000;

const parseObject = (line: string): Record<string, any> | null => {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
};

/** Summe je Feld; null, sobald ein Teil das Feld nicht kennt (gleiche Regel wie die Gesamtzeile im Entrypoint) */
function strictUsageSum(list: (Usage | null)[]): Usage | null {
  if (list.length === 0) return null;
  const sum = (f: keyof Usage) => list.every((u) => u?.[f] != null) ? list.reduce((a, u) => a + (u![f] as number), 0) : null;
  const usage: Usage = { inputTokens: sum("inputTokens"), cachedInputTokens: sum("cachedInputTokens"), cacheWriteTokens: sum("cacheWriteTokens"),
    outputTokens: sum("outputTokens"), reasoningTokens: null, totalTokens: sum("totalTokens") };
  return usage.inputTokens === null && usage.outputTokens === null ? null : usage;
}

/**
 * Ersatz für die fehlende Gesamtzeile (#89, z. B. nach Zeitlimit-Abbruch): summiert die Schrittzeilen (factory-step) der ganzen
 * Datei nach denselben Regeln wie write_total im Entrypoint (je Schritt der von run_step gewählte höchste Wert, Tokens aus
 * modelUsage über alle Modelle). Ein angefangener Schritt (Zeilen hinter der letzten Schrittzeile) zählt mit seiner Ergebniszeile
 * mit dem höchsten Wert, falls schon eine da ist, und ist immer eine Lücke „abgebrochen“. Liefert null ohne Schrittzeilen.
 * Ergebnis ist eine Untergrenze. Kosten null, solange kein Schritt einen Betrag gemeldet hat (z. B. Einzelaufruf ohne Ergebnis).
 */
function sumSteps(file: string): { costUsd: number | null; usage: Usage | null; gaps: UsageGap[]; model: string | null;
  turns: number | null; durationMs: number | null } | null {
  // Zeilenweise in Blöcken (wenig Speicher): erst nur die Schrittzeilen suchen; ohne sie (z. B. improve.sh) ist nichts zu tun
  const steps: { step: unknown; reported: any; unreadable: number }[] = [];
  let lastEnd = -1;
  const scan = scanJobFileLines(file, { maxBytes: STEP_SCAN_BYTES }, (line, end) => {
    if (!line || !line.includes(STEP_MARK)) return;
    const o = parseObject(line.toString("utf8"));
    if (o?.type !== "factory-step") return;
    steps.push({ step: o.step, reported: o.reported && typeof o.reported === "object" ? o.reported : null,
      unreadable: typeof o.unreadable === "number" ? o.unreadable : 0 });
    lastEnd = end;
  });
  if (!scan || steps.length === 0) return null;
  // Dauer und Runden (#90): je Schritt die Summe aus der Schrittzeile, beim angefangenen Schritt die Summe seiner Ergebniszeilen
  const rounds: { turns: unknown; durationMs: unknown }[] = steps.map((s) => ({ turns: s.reported?.num_turns, durationMs: s.reported?.duration_ms }));
  // Angefangener Schritt: lesbare Ergebniszeilen und unlesbare Zeilen hinter der letzten Schrittzeile; zu lange Zeilen (nicht
  // gehalten) zählen als gekürzt
  let top: any = null, bad = 0, rest = 0, long = 0;
  scanJobFileLines(file, { maxBytes: STEP_SCAN_BYTES, from: lastEnd }, (line) => {
    if (!line) { rest++; long++; return; }
    const text = line.toString("utf8");
    if (!text.trim()) return;
    rest++;
    const o = parseObject(text);
    if (!o) { bad++; return; }
    if (o.type !== "result") return;
    rounds.push({ turns: o.num_turns, durationMs: o.duration_ms });
    if (num(o.total_cost_usd) !== null && (top === null || o.total_cost_usd >= top.total_cost_usd)) top = o;
  });
  if (rest) steps.push({ step: "abgebrochen", reported: top, unreadable: bad });
  const priced = steps.map((s) => num(s.reported?.total_cost_usd));
  const tokens = steps.map((s) => s.reported ? fromClaudeModelUsage(s.reported.modelUsage) : null);
  const raw = steps.map((s, i) => ({ step: s.step,
    missing: [...(s.step === "abgebrochen" || !tokens[i] ? ["result"] : tokens[i]!.missing), ...(s.unreadable > 0 ? ["unreadableLines"] : []),
      ...(s.step === "abgebrochen" && long ? ["truncated"] : [])] }));
  // Gekürzt eingelesen (Datei größer als die Grenze): frühere Schrittzeilen können fehlen. Das ist keine unlesbare Zeile.
  const gaps = [...(usageGaps(raw.filter((g) => g.missing.length)) ?? []),
    ...(scan.cut ? [{ step: "protokoll", missing: ["truncated"] }] : [])];
  const model = steps.map((s) => s.reported?.modelUsage).find((m) => m && typeof m === "object" && Object.keys(m).length);
  return {
    costUsd: priced.some((c) => c !== null) ? priced.reduce<number>((a, c) => a + (c ?? 0), 0) : null,
    // Ein angefangener Schritt ohne Ergebniszeile fehlt in den Tokens nur (Lücke), statt die Summe unbekannt zu machen
    usage: strictUsageSum(tokens.filter((t, i) => t || steps[i].step !== "abgebrochen").map((t) => t?.usage ?? null)),
    gaps,
    model: model ? Object.keys(model)[0] : null,
    turns: knownSum(rounds.map((x) => x.turns)),
    durationMs: knownSum(rounds.map((x) => x.durationMs)),
  };
}

/** Summe der bekannten Zahlen (Untergrenze), null ohne eine einzige */
function knownSum(values: unknown[]): number | null {
  const known = values.map(num).filter((v): v is number => v !== null);
  return known.length ? known.reduce((a, v) => a + v, 0) : null;
}

/** Summe je Runde (#90); null, sobald eine Runde das Feld nicht als Zahl meldet (gleiche Regel wie run_step im Entrypoint) */
function roundSum(values: unknown[]): number | null {
  const n = values.map(num);
  return n.length && n.every((v) => v !== null) ? (n as number[]).reduce((a, v) => a + v, 0) : null;
}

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
  containerEnv(cfg: Config, sel: ProviderSelection, env?: Env, entry?: AccessEntry): ContainerEnv;
  readResult(jobDir: string, exitCode?: number, detectClaudeExhaustion?: boolean): RunResult;
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Höchste Rundenzahl über die Schrittliste der Gesamtzeile (#113); keine Liste oder ein Schritt ohne Rundenzahl: unbekannt */
function maxRounds(steps: unknown): number | null {
  if (!Array.isArray(steps) || !steps.length) return null;
  const rounds = steps.map((s) => num(s?.rounds));
  return rounds.some((x) => x === null) ? null : Math.max(...(rounds as number[]));
}

const LIMIT = /\busage(?:_| )limit(?:_| )reached\b|\byou['’]ve hit your limit\b/i;
const BUDGET = /\bcredit balance is too low\b/i;

function resetTime(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string") return;
  if (/^\d{10}(?:\d{3})?$/.test(value)) return resetTime(Number(value));
  const time = Date.parse(value);
  if (Number.isFinite(time)) return time;
}

function claudeError(r: any, tail: string, errTail: string, exitCode: number): Pick<RunResult, "errorKind" | "resetAt"> {
  if (!r.is_error && !exitCode) return {};
  // Das Bauaggregat sammelt Fehlermeldungen separat; sein result kann aus einem erfolgreichen Schritt stammen.
  const errors = r.is_error ? [
    ...(r.subtype === "factory-total" ? [] : [r.result]),
    ...(Array.isArray(r.errors) ? r.errors : []),
  ] : [];
  // Resultat eines Fehlers bzw. Fehlerausgabe, nie gewöhnliche erfolgreiche Agent-Antworten auswerten.
  // Strukturierte Fehler können mehrzeilig sein; unstrukturiertes stderr bleibt zeilenweise (neueste zuerst).
  const isExhaustion = (s: string) => BUDGET.test(s) || LIMIT.test(s);
  const message = [...errors, ...errTail.split("\n").reverse()].find((s): s is string => typeof s === "string" && isExhaustion(s));
  if (!message) return r.is_error ? { errorKind: "other" } : {};
  const line = message.split("\n").find(isExhaustion)!;
  if (BUDGET.test(line)) return { errorKind: "budget" };
  const reset = /\breset(?:s)?(?:_at|At|\s+at|\s+time)?["']?\s*[:=]?\s*["']?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)|\d{10}(?:\d{3})?\b)/i;
  const raw = (line.match(reset) ?? message.match(reset))?.[1];
  let resetAt = resetTime(raw);
  if (resetAt === undefined) {
    for (const event of tail.trim().split("\n").reverse()) {
      if (!event.includes('"rate_limit_event"')) continue;
      try {
        const parsed = JSON.parse(event);
        if (parsed.type !== "rate_limit_event" || parsed.rate_limit_info?.status !== "rejected") continue;
        resetAt = resetTime(parsed.rate_limit_info.resetsAt);
        if (resetAt !== undefined) break;
      } catch {}
    }
  }
  return { errorKind: "limit", ...(resetAt !== undefined ? { resetAt } : {}) };
}

/** Kaskadenzugänge sind strikt 0600; bestehende openaiKeyFile-Regeln bleiben separat. */
function accessValue(entry: AccessEntry): string {
  if (isExtra(entry)) throw new Error("Unzulässige Auswahl.");
  const file = entry.keyFile ?? entry.oauthTokenFile;
  const prefix = `Zugangsdatei für ${entry.id}`;
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${prefix} ist ein Symlink.`);
    throw new Error(`${prefix} fehlt oder ist nicht lesbar.`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${prefix} ist keine reguläre Datei.`);
    if ((st.mode & 0o7777) !== 0o600) throw new Error(`${prefix} muss Modus 0600 haben.`);
    const value = readFileSync(fd, "utf8").split(/\r?\n/)[0].trim();
    if (!value || value.includes("\0")) throw new Error(`${prefix} enthält keinen gültigen Zugangswert.`);
    return value;
  } finally { closeSync(fd); }
}

const claude: Provider = {
  id: "claude",
  label: "Claude Code",
  requiredAccess: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  checkAccess: (env) =>
    env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY ? null : "Weder CLAUDE_CODE_OAUTH_TOKEN noch ANTHROPIC_API_KEY gesetzt",
  containerEnv(cfg, sel, env = process.env, entry) {
    // Ohne Kaskade gewinnt bei beiden Login-Arten weiter das OAuth-Token.
    const name = (entry ? entry.oauthTokenFile !== undefined : env.CLAUDE_CODE_OAUTH_TOKEN)
      ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
    return { model: sel.model ?? cfg.model, env: [name], args: [], processEnv: entry ? { [name]: accessValue(entry) } : {} };
  },
  readResult(jobDir, exitCode = 0, detectClaudeExhaustion = true) {
    // Alle Claude-Aufrufe eines Laufs landen in claude.jsonl, die letzte lesbare Zeile ist das Ergebnis. Unlesbare Zeilen
    // dahinter (abgeschnitten, eingestreuter Text; #88) werden übersprungen und als Lücke „protokoll“ benannt, nie mit Inhalt.
    let r: any = {};
    let skipped = 0;
    const tail = readJobFile(join(jobDir, "claude.jsonl"), TAIL_BYTES) ?? "";
    for (const line of tail.split("\n").reverse()) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { r = parsed; break; }
      } catch {}
      skipped++;
    }
    const errTail = readJobFile(join(jobDir, "claude.err"), 1500) ?? "";
    const error = detectClaudeExhaustion ? claudeError(r, tail, errTail, exitCode) : r.is_error ? { errorKind: "other" as const } : {};
    const isError = !!r.is_error || error.errorKind === "limit" || error.errorKind === "budget";
    // Gesamtzeile (factory-total): usage ist dort schon aus modelUsage summiert, Lücken je Schritt stehen in usageGaps.
    // Sonst eine Ergebniszeile eines Einzelaufrufs: Tokens aus modelUsage (#86), nie aus usage (nur die letzte Runde).
    const total = r.subtype === "factory-total";
    // Ohne Gesamtzeile (Zeitlimit-Abbruch, Absturz) summiert der Runner die Schrittzeilen selbst, als Untergrenze (#89).
    const steps = total ? null : sumSteps(join(jobDir, "claude.jsonl"));
    if (steps) {
      // Unlesbare Zeilen am Ende stehen normalerweise schon im angefangenen Schritt („abgebrochen“); sonst eigene Lücke
      const gaps = skipped && !steps.gaps.some((g) => g.missing.includes("unreadableLines"))
        ? [...steps.gaps, { step: "protokoll", missing: ["unreadableLines"] }] : steps.gaps;
      return {
        isError,
        resultText: typeof r.result === "string" ? r.result : null,
        turns: steps.turns,
        durationMs: steps.durationMs,
        cliComplete: false,
        costUsd: steps.costUsd,
        costComplete: false,
        usage: steps.usage,
        usageComplete: false,
        ...(gaps.length ? { usageGaps: gaps } : {}),
        reportedModel: steps.model,
        ...error,
        errTail,
      };
    }
    const call = !total && r.type === "result" ? fromClaudeModelUsage(r.modelUsage) : undefined;
    const gaps = [...(total ? usageGaps(r.usageGaps) ?? [] : call?.missing.length ? [{ step: "aufruf", missing: call.missing }] : []),
      ...(skipped ? [{ step: "protokoll", missing: ["unreadableLines"] }] : [])];
    // Kosten vollständig (#89): Die Gesamtzeile sagt es selbst (costComplete); ältere Gesamtzeilen ohne das Feld: keine Lücke
    // „result“ bzw. „unreadableLines“. Unlesbare Zeilen hinter der letzten lesbaren Zeile machen die Kosten immer unvollständig.
    const costComplete = !skipped && (typeof r.costComplete === "boolean" ? r.costComplete
      : !gaps.some((g) => g.missing.includes("result") || g.missing.includes("unreadableLines")));
    // Dauer und Runden (#90): Die Gesamtzeile trägt die Summe über alle Runden und sagt selbst, ob sie vollständig ist
    // (cliComplete); ältere Gesamtzeilen ohne das Feld zählten je Schritt nur die letzte Runde → Untergrenze. Ohne Gesamtzeile
    // (z. B. improve.sh) summiert der Runner alle Ergebniszeilen im gelesenen Ende; ist die Datei größer, ist es eine Untergrenze.
    let turns = num(r.num_turns), durationMs = num(r.duration_ms), cliComplete = typeof r.cliComplete === "boolean" ? r.cliComplete : false;
    if (!total && r.type === "result") {
      const rounds = tail.split("\n").map(parseObject).filter((o) => o?.type === "result") as Record<string, any>[];
      let size = 0;
      try { size = lstatSync(join(jobDir, "claude.jsonl")).size; } catch {}
      const whole = size <= TAIL_BYTES;
      const sum = whole ? roundSum : knownSum;
      turns = sum(rounds.map((o) => o.num_turns));
      durationMs = sum(rounds.map((o) => o.duration_ms));
      cliComplete = whole && turns !== null && durationMs !== null;
    }
    if (skipped) cliComplete = false;
    return {
      isError,
      resultText: typeof r.result === "string" ? r.result : null,
      turns,
      durationMs,
      ...(cliComplete || (turns === null && durationMs === null) ? {} : { cliComplete: false }),
      costUsd: num(r.total_cost_usd),
      ...(total ? { stepsWallMs: num(r.steps_wall_ms), waitMs: num(r.wait_ms), maxRounds: maxRounds(r.steps) } : {}),
      usage: total ? fromClaudeUsage(r.usage) : call?.usage ?? null,
      ...(gaps?.length ? { usageGaps: gaps, usageComplete: false } : {}),
      ...(costComplete ? {} : { costComplete: false }),
      reportedModel: r.modelUsage && typeof r.modelUsage === "object" ? Object.keys(r.modelUsage)[0] ?? null : null,
      ...error,
      errTail,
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
  containerEnv(cfg, sel, _env, entry): ContainerEnv {
    if (isExtra(entry)) {
      const allowed = cfg.openai?.models;
      if (!isModelName(sel.model) || !Array.isArray(allowed) || !allowed.includes(sel.model)) {
        throw new Error("Kein freigegebenes Modell für die Zusatzstufe.");
      }
      return {
        model: sel.model, env: [], processEnv: {},
        args: ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "-e", "FACTORY_EXTRA=1"],
      };
    }
    const r = entry ? { key: accessValue(entry) } : readOpenaiKey(cfg);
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

const PROVIDERS: Partial<Record<ProviderId, Provider>> = { claude, openai };

export const isProviderId = (v: string): v is ProviderId => v === "claude" || v === "openai";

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
