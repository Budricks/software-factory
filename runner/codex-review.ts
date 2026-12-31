// Eine Codex-Prüfung für einen PR-Kopf (#170): Auftrag zusammenstellen, Codex starten, Ausgabe auswerten, Bericht ablegen.
// Grundsatz: PASS gibt es nur bei Exit-Code 0, abgeschlossenem Durchgang, eindeutiger Urteilszeile und abgelegtem Bericht.
// Konto und Wegwerf-Checkout kommen über `launch` herein: Der Runner startet Prüfungen nur über `codex-isolation.ts` (#171).

import { accessSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { classifyCodexFailure, codexOutputReader, parseVerdict, type CodexFailure, type CodexOutput } from "./codex-output.ts";
import { runProcess, type ProcessCommand } from "./codex-process.ts";
import { CODEX_ARGS, isLocked } from "./codex-lock.ts";
import { buildCodexPrompt, riskClass, type RiskClass } from "./codex-prompt.ts";
import { readJobFile } from "./jobfile.ts";
import { createPrivate, redactProtocol } from "./protocol.ts";
import type { Usage } from "./usage.ts";
import { istCommitSha } from "./verify.ts";

/** Harte Zeitgrenze einer Prüfung (Spec #169): 30 Minuten. Kürzer ist möglich, länger nicht. */
export const CODEX_TIMEOUT_MS = 30 * 60_000;
const KILL_GRACE_MS = 5_000;
const PREVIOUS_REPORT_MAX = 200_000;

/** Fertiger Aufruf aus der Startvorbereitung. `reportOwner`: Konto, dem der Bericht gehören soll (sonst dem Runner). */
export type LaunchedCommand = ProcessCommand & { reportOwner?: { uid: number; gid: number } };

export type CodexReviewInput = {
  pr: number;
  headSha: string;
  baseSha: string;
  /** Runde dieser Prüfung (zählt der Aufrufer je PR); bestimmt den Berichtsnamen */
  round: number;
  reportDir: string;
  /** Titel und Beschreibung des PRs */
  prText: string;
  /** Titel und Text des Karten-Issues, daraus kommt auch die Risikoklasse */
  issueText: string;
  /**
   * Naht für #171: macht aus den Codex-Argumenten den vollständigen Aufruf (Programm, Konto, Checkout, Sperren). `env` ist die
   * ganze Umgebung. Fehlen im Ergebnis die Sperren oder der Kontowechsel, startet nichts. Wirft sie, gilt die Prüfung als „nicht ausgeführt“. `signal` meldet Abbruch und Zeitgrenze; was sie danach
   * noch anlegt, muss sie selbst aufräumen. Ein Checkout darf erst nach `done` entfernt werden.
   */
  launch: (args: string[], signal: AbortSignal) => LaunchedCommand | Promise<LaunchedCommand>;
  /** UID des Runners (Vorgabe: die eigene). Als root startet Codex nur mit Wechsel in ein anderes Konto. */
  runnerUid?: number;
  /** Zugangsdatei von Codex: Geprüft wird nur, ob es sie gibt. Gelesen wird sie nie. */
  authFile?: string;
  /** Bekannte Zugangswerte, die zusätzlich zu den gemeinsamen Mustern geschwärzt werden */
  secrets?: string[];
  timeoutMs?: number;
  /** Frist zwischen SIGTERM und SIGKILL */
  killGraceMs?: number;
  log?: (event: string, data: Record<string, unknown>) => void;
};

export type NotRunReason = CodexFailure | "isolation" | "eingabe" | "bericht" | "zugangsdatei" | "start" | "zeitgrenze" | "abgebrochen" | "ausgabe";

type Common = { pr: number; headSha: string; round: number; risk: RiskClass; usage: Usage | null; costUsd: number | null; durationMs: number };
export type CodexReviewResult =
  | Common & { outcome: "PASS" | "FAIL" | "unklar"; reason: null; detail: null; reportPath: string }
  /** `detail`: geschwärzter Klartext für die Meldung, nie Ausgabe von Codex */
  | Common & { outcome: "nicht ausgeführt"; reason: NotRunReason; detail: string; reportPath: null };

export type CodexReview = {
  /** Endet immer mit einem Ergebnis, lehnt nie ab. Danach läuft kein Prozess der Prüfung mehr (sonst steht es in `detail`). */
  done: Promise<CodexReviewResult>;
  /** Für den Poll: Ergebnis oder null, solange die Prüfung läuft */
  result: () => CodexReviewResult | null;
  /** Bricht samt Kindprozessen ab; Ergebnis „nicht ausgeführt“ (`abgebrochen`). Mehrfach und nach dem Ende harmlos. */
  abort: () => void;
};

const FAILURE_TEXT: Record<CodexFailure, string> = {
  "nicht-installiert": "Codex ist nicht installiert oder nicht ausführbar.",
  anmeldung: "Codex ist nicht angemeldet oder die Anmeldung ist abgelaufen.",
  kontingent: "Das Nutzungskontingent von Codex ist erschöpft.",
  "nicht-erreichbar": "Der Codex-Dienst war nicht erreichbar.",
  "exit-code": "Codex endete mit einem Fehler.",
};

/** Grund für „nicht ausgeführt“; die Startvorbereitung kann ihn ebenfalls werfen. */
export class NotRun extends Error {
  reason: NotRunReason;
  constructor(reason: NotRunReason, detail: string) { super(detail); this.reason = reason; }
}

export const reportName = (pr: number, round: number) => `codex-pr${pr}-r${round}.txt`;
const isPositiveInt = (v: number) => Number.isSafeInteger(v) && v > 0;

/** Namen der Berichte dieses PRs im Ordner, nach Runde sortiert */
const reportsOf = (dir: string, pr: number) => readdirSync(dir)
  .map((name) => ({ name, round: Number(/^codex-pr(\d+)-r([1-9]\d*)\.txt$/.exec(name)?.[2]) }))
  .filter((r) => r.round > 0 && r.name === reportName(pr, r.round))
  .sort((a, b) => a.round - b.round);
/** Höchste Runde, für die im Ordner ein Bericht dieses PRs liegt; 0 ohne Bericht. Wirft, wenn der Ordner nicht lesbar ist. */
export const lastReportRound = (dir: string, pr: number): number => reportsOf(dir, pr).at(-1)?.round ?? 0;

/** Berichte dieses PRs samt Text. Links und andere Sonderdateien werden genannt, aber nicht gelesen. */
function previousReports(dir: string, pr: number): { name: string; text: string }[] {
  return reportsOf(dir, pr)
    .map(({ name }) => ({ name, text: readJobFile(join(dir, name), PREVIOUS_REPORT_MAX) ?? "(nicht lesbar)" }));
}

/** Prüft vor dem Start, dass der Bericht abgelegt werden kann: Ohne freien Platz wäre die Prüfung vergeblich. */
function checkReportTarget(dir: string, path: string) {
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error("kein Ordner");
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch { throw new NotRun("bericht", "Der Berichtsordner fehlt, ist ein Link oder nicht beschreibbar."); }
  if (lstatSync(path, { throwIfNoEntry: false })) throw new NotRun("bericht", "Für diese Runde gibt es schon einen Bericht.");
}

const count = (n: number | null) => (n === null ? "unbekannt" : String(n));

function reportText(o: CodexReviewInput, risk: RiskClass, verdict: string, out: CodexOutput): string {
  const u = out.usage;
  return [
    `Codex-Prüfung PR #${o.pr}, Runde ${o.round}`,
    `Kopf: ${o.headSha}`,
    `Basis: ${o.baseSha}`,
    `Risikoklasse: ${risk}`,
    `Ergebnis: ${verdict}`,
    u ? `Tokens: Eingabe ${count(u.inputTokens)} (davon Cache ${count(u.cachedInputTokens)}), Ausgabe ${count(u.outputTokens)}` : "Tokens: unbekannt",
    "Kosten: unbekannt", // Codex meldet keinen Betrag
    "", "---", "",
    out.finalText?.trim() || "(keine Abschlussantwort)",
    "",
  ].join("\n");
}

/** Startet eine Prüfung und kehrt sofort zurück. */
export function startCodexReview(o: CodexReviewInput): CodexReview {
  const begin = Date.now();
  const risk = riskClass(o.issueText);
  const redact = (text: string) => redactProtocol(text, o.secrets ?? []);
  const log = (event: string, data: Record<string, unknown>) => {
    try { o.log?.(event, { pr: o.pr, head: o.headSha, round: o.round, ...data }); } catch {} // Ein Logfehler ändert kein Ergebnis
  };
  const controller = new AbortController();
  const { signal } = controller;
  let stopReason: NotRun | null = null;
  let usage: Usage | null = null;
  let finished: CodexReviewResult | null = null;

  const stop = (reason: NotRun) => {
    if (stopReason || finished) return;
    stopReason = reason;
    controller.abort();
  };
  const timeoutMs = Math.min(o.timeoutMs ?? CODEX_TIMEOUT_MS, CODEX_TIMEOUT_MS);
  const timer = setTimeout(() => stop(new NotRun("zeitgrenze", `Zeitgrenze von ${Math.round(timeoutMs / 6_000) / 10} Minuten überschritten.`)), timeoutMs);
  const throwIfStopped = () => { if (stopReason) throw stopReason; };

  async function prepare(): Promise<LaunchedCommand> {
    const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(stopReason), { once: true }));
    let command: LaunchedCommand;
    try { command = await Promise.race([(async () => o.launch([...CODEX_ARGS], signal))(), stopped]); }
    catch (e) {
      throwIfStopped();
      if (e instanceof NotRun) throw e;
      throw new NotRun("start", `Codex ließ sich nicht vorbereiten: ${e instanceof Error ? e.message : String(e)}`);
    }
    throwIfStopped();
    // Ein fehlender Arbeitsordner meldet beim Start ebenfalls ENOENT und sähe sonst wie ein fehlendes Codex aus
    if (!command.cmd[0] || !statSync(command.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new NotRun("start", "Befehl oder Arbeitsordner für Codex fehlt.");
    }
    if (!isLocked(command.cmd, o.runnerUid ?? process.getuid?.() ?? 0)) {
      throw new NotRun("isolation", "Der Aufruf von Codex enthält nicht alle Sperren oder keinen Kontowechsel.");
    }
    return command;
  }

  async function review(): Promise<{ outcome: "PASS" | "FAIL" | "unklar"; reportPath: string }> {
    await null; // Aufrufer nicht aufhalten; ein sofortiges abort() greift noch vor dem Start
    throwIfStopped();
    if (!isPositiveInt(o.pr) || !isPositiveInt(o.round) || !istCommitSha(o.headSha) || !istCommitSha(o.baseSha)) {
      throw new NotRun("eingabe", "PR-Nummer, Runde, Kopf oder Basis ist ungültig.");
    }
    const reportPath = join(o.reportDir, reportName(o.pr, o.round));
    checkReportTarget(o.reportDir, reportPath);
    if (o.authFile !== undefined && !existsSync(o.authFile)) throw new NotRun("zugangsdatei", "Die Zugangsdatei von Codex fehlt.");
    const prompt = buildCodexPrompt({
      pr: o.pr, headSha: o.headSha, baseSha: o.baseSha, risk, prText: redact(o.prText), issueText: redact(o.issueText),
      previousReports: previousReports(o.reportDir, o.pr).map((r) => ({ name: r.name, text: redact(r.text) })),
    });
    const command = await prepare();

    log("codex:start", { risk });
    const reader = codexOutputReader();
    const end = await runProcess(command, { input: prompt, signal, graceMs: o.killGraceMs ?? KILL_GRACE_MS, onLine: reader.line });
    const out = reader.result();
    usage = out.usage;
    if (stopReason && !end.stopped) (stopReason as NotRun).message += " Ein Prozess ließ sich nicht beenden und läuft womöglich weiter.";
    throwIfStopped();
    if (end.spawnError) {
      throw end.spawnError === "ENOENT" || end.spawnError === "EACCES"
        ? new NotRun("nicht-installiert", FAILURE_TEXT["nicht-installiert"])
        : new NotRun("start", `Codex ließ sich nicht starten (${end.spawnError}).`);
    }
    if (end.code !== 0) {
      const kind = classifyCodexFailure(end.code, `${out.errorText}\n${end.stderrTail}`);
      throw new NotRun(kind, `${FAILURE_TEXT[kind]} (Exit-Code ${end.code ?? "keiner, durch Signal beendet"})`);
    }
    if (!out.completed) throw new NotRun("ausgabe", "Codex hat keinen abgeschlossenen Durchgang gemeldet.");

    const outcome = parseVerdict(out.finalText);
    let created: boolean;
    try { created = createPrivate(reportPath, redact(reportText(o, risk, outcome, out)), command.reportOwner); }
    catch (e) { throw new NotRun("bericht", `Der Bericht ließ sich nicht schreiben (${(e as NodeJS.ErrnoException).code ?? "unbekannt"}).`); }
    if (!created) throw new NotRun("bericht", "Für diese Runde gibt es inzwischen einen anderen Bericht.");
    return { outcome, reportPath };
  }

  const common = (): Common => ({ pr: o.pr, headSha: o.headSha, round: o.round, risk, usage, costUsd: null, durationMs: Date.now() - begin });
  const done = review().then(
    (r): CodexReviewResult => ({ ...common(), ...r, reason: null, detail: null }),
    (e): CodexReviewResult => ({
      ...common(), outcome: "nicht ausgeführt", reportPath: null, reason: e instanceof NotRun ? e.reason : "start",
      detail: redact(e instanceof Error ? e.message : String(e)),
    }),
  ).then((r) => {
    clearTimeout(timer);
    finished = r;
    log("codex:end", { outcome: r.outcome, reason: r.reason, detail: r.detail, usage: r.usage, durationMs: r.durationMs });
    return r;
  });
  return { done, result: () => finished, abort: () => stop(new NotRun("abgebrochen", "Die Prüfung wurde abgebrochen.")) };
}
