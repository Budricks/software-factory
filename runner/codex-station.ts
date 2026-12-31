// Codex-Prüfstation (#172): prüft den abgenommenen PR-Kopf, zählt Runden, merkt Urteile und meldet sie im Issue.
// Die Station führt je Karte eine eigene Zustandsdatei. Nur daraus kommt ein PASS, nie aus einem Kommentar oder Bericht.
// GitHub, Metrik und Codex selbst kommen über `StationIo` herein; Label setzt die Station nie.
// Ablauf je Durchlauf: settleReviews → (Repo-Pflege) prepareCard → startDueReview, sobald der Planer einen Platz vergibt.

import { accessSync, constants, chownSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { acceptedText, askDecision, askText, bothText, isAskCommand, voidText, type AskReply, type CodexAsk } from "./codex-ask.ts";
import { defuse, fixPrompt, isPlanned, quoteFindings, readFindings, type CodexFix } from "./codex-fix.ts";
import { cleanupCodexRuns, hasRunFolders, startIsolatedCodexReview, stopOrphanedCodexRuns, type CodexIsolationConfig, type IsolatedReviewInput } from "./codex-isolation.ts";
import { isAccountName } from "./codex-lock.ts";
import { OFF_REASON, offReviewText, retireState } from "./codex-off.ts";
import { otherProcessAlive, ownProcess, type ProcessId } from "./codex-process.ts";
import { lastReportRound, reportName, type CodexReview, type CodexReviewResult } from "./codex-review.ts";
import { CHANGE_COMMAND, CODEX_RETRY_COMMAND, commandFooter } from "./command.ts";
import { readJobFile } from "./jobfile.ts";
import { redactProtocol } from "./protocol.ts";
import { factoryBranch, isSha, PrNotUnique, type StackPr } from "./stack.ts";
import type { Usage } from "./usage.ts";

// ---------- Config ----------

/** Config-Feld `codexStation`. Beschreibung: docs/codex-pruefstation.md */
export type CodexStationSettings = {
  /** Schalter; nur `true` schaltet ein */
  enabled?: boolean;
  /** Berichtsordner, absolut und vorhanden. Pflicht: Ohne ihn bleibt die Station aus. */
  reportDir?: string;
  /** Konto, in dem Codex läuft und angemeldet ist; nie root */
  account?: string;
  /** Absoluter Pfad zum eigenständigen Codex-Programm */
  codexBin?: string;
  /** Ordner nur für Wegwerf-Checkouts, absolut, nicht unter /tmp */
  workRoot?: string;
};
export type StationConfig = { reportDir: string; account: string; codexBin: string; workRoot: string };

function readableFolder(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || !(st.mode & 0o444) || !(st.mode & 0o111)) return false;
    accessSync(dir, constants.R_OK | constants.X_OK);
    return true;
  } catch { return false; }
}

/** Geprüfte Angaben. Wirft nie: Ein Fehler lässt nur die Station aus, nicht die Factory. */
export function stationConfig(raw: unknown): { station: StationConfig | null; warning: string | null } {
  if (raw === undefined || raw === null) return { station: null, warning: null };
  const off = (why: string) => ({ station: null, warning: `Codex-Prüfstation bleibt aus: ${why}` });
  if (typeof raw !== "object" || Array.isArray(raw)) return off("`codexStation` ist kein Objekt.");
  const c = raw as Record<string, unknown>;
  if (c.enabled === undefined || c.enabled === false) return { station: null, warning: null };
  if (c.enabled !== true) return off("`codexStation.enabled` ist weder true noch false.");
  const path = (v: unknown): v is string => typeof v === "string" && isAbsolute(v) && !/[\n\0]/.test(v);
  const { reportDir, account, codexBin, workRoot } = c;
  if (!path(reportDir)) return off("`codexStation.reportDir` (Berichtsordner) fehlt oder ist kein absoluter Pfad.");
  if (!isAccountName(account)) return off("`codexStation.account` fehlt, ist ungültig oder root.");
  if (!path(codexBin)) return off("`codexStation.codexBin` fehlt oder ist kein absoluter Pfad.");
  if (!path(workRoot)) return off("`codexStation.workRoot` fehlt oder ist kein absoluter Pfad.");
  if (!readableFolder(reportDir)) return off("Der Berichtsordner fehlt oder ist nicht lesbar.");
  return { station: { reportDir, account, codexBin, workRoot }, warning: null };
}

const stationFile = (dataDir: string) => join(dataDir, "state", "codex-station.json");
/** Angaben der zuletzt gestarteten Prüfung: So findet auch ein Runner mit geleerter Config, was aufzuräumen ist (#176). */
function rememberStation(dataDir: string, { reportDir, account, codexBin, workRoot }: StationConfig) {
  writeAtomic(stationFile(dataDir), JSON.stringify({ reportDir, account, codexBin, workRoot }));
}
/** Angaben fürs Abschalten: die gemerkten, sonst die der Config. Was fehlt, ist leer; die Isolation prüft sie vor Gebrauch erneut. */
export function lastStation(dataDir: string, raw: unknown): StationConfig {
  let saved: unknown;
  try { saved = JSON.parse(readFileSync(stationFile(dataDir), "utf8")); } catch {}
  const from = (isObject(saved) ? saved : isObject(raw) ? raw : {}) as Record<string, unknown>;
  const text = (k: string) => (typeof from[k] === "string" && !/[\n\0]/.test(from[k] as string) ? from[k] as string : "");
  const path = (k: string) => (isAbsolute(text(k)) ? text(k) : "");
  return { reportDir: path("reportDir"), account: text("account"), codexBin: path("codexBin"), workRoot: path("workRoot") };
}

// ---------- Zustand je Karte ----------

export type CodexTrigger = "abnahme" | "befehl";
export type CodexVerdict = { pr: number; head: string; round: number; outcome: "PASS" | "FAIL" | "unklar"; report: string; runId: string; at: string };
export type CodexState = {
  version: 1;
  /** Höchste gezählte Runde je PR-Nummer */
  rounds: Record<string, number>;
  /** Letztes gezähltes Urteil. Gilt nur für genau diesen PR und Kopf; entfällt beim Start der nächsten Prüfung. */
  verdict?: CodexVerdict;
  /** Zuletzt ausgewertete bestandene Abnahme und ihr Kopf (null: nicht festgehalten). Macht finish() wiederholbar. */
  acceptance?: { runId: string; head: string | null };
  /** Ausstehende Prüfung. `head`: abgenommener Kopf; null (Befehl): der Kopf beim Start */
  due?: { trigger: CodexTrigger; head: string | null };
  /** Gestartet, aber noch nicht ausgewertet. Kennt der Runner sie nicht mehr, gilt sie als abgebrochen. */
  running?: { runId: string; trigger: CodexTrigger; pr: number; head: string; round: number; startedAt: string; owner: ProcessId | null };
  /** Änderungswunsch mit den Befunden einer Prüfung: vorgemerkt oder gestartet (runner/codex-fix.ts) */
  fix?: CodexFix;
  /** Offene Rückfrage zu `verdict` (runner/codex-ask.ts). Bleibt neben einem vorgemerkten `fix` stehen, bis dessen Lauf gestartet ist. */
  ask?: CodexAsk;
  /** Verbrauchte Befehle (Schlüssel login@zeit) */
  handled: string[];
  /** Noch nicht abgesetzte Meldungen */
  notices: { id: string; text: string }[];
};

export class CodexStateError extends Error {}
export const codexStateFile = (dataDir: string, repo: string, n: number) => join(dataDir, "state", `${repo.replace("/", "__")}__${n}.codex.json`);

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const isTrigger = (v: unknown) => v === "abnahme" || v === "befehl";

function isState(s: unknown): s is CodexState {
  if (!isObject(s) || s.version !== 1 || !isObject(s.rounds) || !Object.entries(s.rounds).every(([pr, r]) => isCount(Number(pr)) && isCount(r))) return false;
  if (!Array.isArray(s.handled) || !s.handled.every(isText)) return false;
  if (!Array.isArray(s.notices) || !s.notices.every((n) => isObject(n) && isText(n.id) && isText(n.text))) return false;
  const bound = (v: any) => isObject(v) && isCount(v.pr) && isSha(v.head) && isCount(v.round) && isText(v.runId);
  const { verdict: v, acceptance: a, due: d, running: r, fix: f, ask: q } = s;
  return (v === undefined || bound(v) && ["PASS", "FAIL", "unklar"].includes(v.outcome) && s.rounds[v.pr] >= v.round) &&
    (a === undefined || isObject(a) && isText(a.runId) && (a.head === null || isSha(a.head))) &&
    (d === undefined || isObject(d) && isTrigger(d.trigger) && (isSha(d.head) || d.head === null && d.trigger === "befehl")) &&
    (r === undefined || bound(r) && isTrigger(r.trigger) && isText(r.startedAt)) &&
    (f === undefined || bound(f) && (f.note === undefined || isText(f.note)) && (f.by === undefined || isText(f.by)) && (f.startedAt === undefined || isText(f.startedAt))) &&
    (q === undefined || isObject(q) && isText(q.runId) && q.runId === v?.runId && (q.askedAt === undefined || isText(q.askedAt)) && (q.done === undefined || q.done === true));
}

/** undefined: keine Datei. Unlesbar oder ungültig ist ein Fehler, nie ein leerer Zustand: Sonst begänne die Zählung von vorn. */
export function readCodexState(file: string): CodexState | undefined {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CodexStateError("Codex-Zustand nicht lesbar", { cause: e });
  }
  let s: unknown;
  try { s = JSON.parse(text); } catch (e) { throw new CodexStateError("Codex-Zustand ist kein JSON", { cause: e }); }
  if (!isState(s)) throw new CodexStateError("Codex-Zustand hat ein ungültiges Format");
  return s;
}

export function writeCodexState(file: string, s: CodexState) {
  if (!isState(s)) throw new CodexStateError("Ungültiger Codex-Zustand wird nicht geschrieben");
  writeAtomic(file, JSON.stringify(s));
}
function writeAtomic(file: string, text: string) {
  mkdirSync(join(file, ".."), { recursive: true });
  const fd = openSync(`${file}.tmp`, "w", 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(`${file}.tmp`, file);
}
const emptyState = (): CodexState => ({ version: 1, rounds: {}, handled: [], notices: [] });

/**
 * Hat genau dieser Kopf dieses PRs ein gültiges PASS? Während einer laufenden oder ausstehenden Prüfung und bei kaputtem Zustand nein.
 * Einzige Quelle für „geprüfte Stapelbasis“ (#175).
 */
export function hasCodexPass(dataDir: string, repo: string, n: number, pr: number, sha: string): boolean {
  try {
    const s = readCodexState(codexStateFile(dataDir, repo, n));
    return !!s && !s.running && !s.due && s.verdict?.outcome === "PASS" && s.verdict.pr === pr && s.verdict.head === sha;
  } catch { return false; }
}

// ---------- Naht nach außen ----------

/** Die Aufrufe aus codex-isolation.ts; in Tests ersetzt (runner/fixtures/codex-fake.ts). */
export type CodexRunner = {
  start: (input: IsolatedReviewInput, cfg: CodexIsolationConfig) => CodexReview;
  stopOrphans: (cfg: CodexIsolationConfig) => Promise<boolean>;
  cleanup: (cfg: CodexIsolationConfig) => Promise<string[]>;
};
const REAL: CodexRunner = { start: startIsolatedCodexReview, stopOrphans: stopOrphanedCodexRuns, cleanup: cleanupCodexRuns };
let codexRunner = REAL;
/** Nur für Tests; null stellt das Original wieder her. */
export const setCodexRunner = (r: CodexRunner | null) => { codexRunner = r ?? REAL; };

export type CodexRunRecord = {
  repo: string; issue: number; pr: number; headSha: string; round: number; trigger: CodexTrigger; runId: string;
  status: "codex-pass" | "codex-fail" | "codex-unklar" | "codex-nicht-ausgefuehrt" | "codex-verworfen";
  /** Grund bei „nicht ausgeführt“ und „verworfen“ (geschwärzt) */
  reason: string | null;
  durationMs: number | null; usage: Usage | null;
};
export type StationIo = {
  dataDir: string; config: StationConfig;
  /** Mehrere Repos teilen den Berichtsordner: Dann bekommt jedes einen Unterordner, sonst läsen Prüfungen fremde Berichte. */
  manyRepos: boolean;
  /** Eindeutiger PR der Karte, frisch gelesen; wirft `PrNotUnique` bei mehreren und sonst bei Lesefehlern */
  pull: (repo: string, n: number) => Promise<StackPr | undefined>;
  ref: (repo: string, branch: string) => Promise<string | undefined>;
  comment: (repo: string, n: number, text: string) => Promise<void>;
  /** Bekannte Zugangswerte des Runners für die Schwärzung */
  secrets: () => Promise<string[]>;
  gitAuth: NonNullable<CodexIsolationConfig["gitAuth"]>;
  /** Laufbericht und Metrik */
  record: (r: CodexRunRecord) => void;
  log: (event: string, data: Record<string, unknown>) => void;
};
type Card = { repo: string; issue: number };

// ---------- Laufende Prüfungen (nur im Speicher) ----------

type Live = Card & { dataDir: string; run: NonNullable<CodexState["running"]>; review: CodexReview; secrets: string[]; dropped: string | null };
const live = new Map<string, Live>();
const recovered = new Set<string>(); // Datenordner, deren Reste nach dem Runner-Start schon aufgeräumt sind
let stopping = false;
const liveKey = (dataDir: string, c: Card) => `${dataDir}:${c.repo}#${c.issue}`;
const isRunning = (l: Live) => l.review.result() === null;

/** Laufende Prüfungen als belegte Plätze. Eine beendete, noch nicht ausgewertete belegt keinen mehr. */
export const runningReviews = (dataDir: string): (Card & { codex: true })[] =>
  [...live.values()].filter((l) => l.dataDir === dataDir && isRunning(l)).map(({ repo, issue }) => ({ repo, issue, codex: true }));

/** Bricht die Prüfung einer Karte ab; ihr Ergebnis wird verworfen, ohne Meldung. */
export function dropReview(dataDir: string, c: Card, why: string) {
  const l = live.get(liveKey(dataDir, c));
  if (!l || l.dropped) return;
  l.dropped = why;
  l.review.abort();
}
const EXIT_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
/** Nur solange eine Prüfung läuft: erst Codex beenden, dann mit demselben Signal enden. Ein zweites Signal wirkt sofort. */
const onExitSignal = (sig: NodeJS.Signals) => {
  const quit = () => { for (const s of EXIT_SIGNALS) process.off(s, onExitSignal); process.kill(process.pid, sig); };
  if (stopping) quit(); else void stopCodexReviews().finally(quit);
};
function remember(key: string, l: Live) {
  if (!live.size) for (const s of EXIT_SIGNALS) process.on(s, onExitSignal);
  live.set(key, l);
}
function forget(key: string) {
  if (live.delete(key) && !live.size) for (const s of EXIT_SIGNALS) process.off(s, onExitSignal);
}
/**
 * Ordentliches Ende des Runners: alle Prüfungen samt Kindprozessen abbrechen und auf ihr Ende warten. Danach startet keine mehr. Die
 * Zustandsdateien behalten `running`, der nächste Runner meldet sie als „nicht ausgeführt“.
 */
export async function stopCodexReviews(timeoutMs = 30_000) {
  stopping = true;
  const all = [...live.values()];
  for (const l of all) l.review.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(all.map((l) => l.review.done)), new Promise((r) => { timer = setTimeout(r, timeoutMs); })]);
  clearTimeout(timer);
}
/** Nur für Tests: Speicher wie nach einem harten Neustart des Runners. */
export function forgetCodexReviews() {
  for (const key of [...live.keys()]) forget(key);
  recovered.clear();
  offCleared.clear();
  offProblem.clear();
  stopping = false;
}

// ---------- Meldungen ----------

/** Macht fremden Text für einen Factory-Kommentar wirkungslos: keine Marker, keine Erwähnungen, keine eigene Befehlszeile. */
const harmless = (text: string) => defuse(text.replace(/\s+/g, " ")).trim().slice(0, 500);
const retryHint = commandFooter("Neu starten lässt sie sich nur mit einem Kommentar mit dieser eigenen Zeile:", CODEX_RETRY_COMMAND);
const notRunText = (reason: string) => `### ⚠️ Codex-Prüfung nicht ausgeführt\n\n**Grund:** ${harmless(reason)}\n\nDas ist kein PASS und zählt nicht als Runde. Die Factory wiederholt die Prüfung nicht von selbst.\n\n${retryHint}`;
const noFixText = (reason: string) => `### ℹ️ Automatischer Nachtrag entfällt\n\n**Grund:** ${harmless(reason)}\n\n` +
  `Die Factory startet ihn nicht von selbst. Ein Änderungswunsch, der schon vorliegt, startet ohne die Codex-Befunde.\n\n` +
  commandFooter("Für einen eigenen Änderungswunsch schreib einen Kommentar mit dieser eigenen Zeile (dazu den Wunsch als Text):", CHANGE_COMMAND);
/** Der Nachtrag entfällt, die Karte wird trotzdem gebaut (Nachzug im Stapel) */
const buildsAnywayText = (reason: string, by?: string) => `### ℹ️ ${by ? "Nachbesserung" : "Automatischer Nachtrag"} entfällt\n\n**Grund:** ${harmless(reason)}\n\n` +
  `Bau und Abnahme der Karte laufen trotzdem, ohne die Codex-Befunde. Nach bestandener Abnahme prüft Codex den neuen Kopf.`;
const count = (n: number | null | undefined) => (n == null ? "unbekannt" : n.toLocaleString("de-DE"));

function verdictText(v: CodexVerdict, r: CodexReviewResult): string {
  const title = { PASS: "✅ Codex-Prüfung: PASS", FAIL: "❌ Codex-Prüfung: FAIL", unklar: "❓ Codex-Prüfung: unklar" }[v.outcome];
  const meaning = {
    PASS: "Der Merge bleibt bei dir. Ein neuer Kopf macht dieses Urteil ungültig.",
    FAIL: "Die Befunde stehen im Bericht.",
    unklar: "Im Bericht fehlt ein eindeutiges Urteil. Das ist kein PASS.",
  }[v.outcome];
  return `### ${title}\n\nPR #${v.pr} · Runde ${v.round} · Kopf \`${v.head}\`\nBericht: \`${v.report}\` · Dauer: ${Math.round(r.durationMs / 60_000)} Min. · ` +
    `Tokens: Eingabe ${count(r.usage?.inputTokens)}, Ausgabe ${count(r.usage?.outputTokens)} · Kosten: unbekannt\n\n${meaning}`;
}

export const noticeMark = (id: string) => `<!-- codex-meldung: ${id} -->`;
/** Setzt ausstehende Meldungen ab. `posted`: Steht sie schon im Issue (Abbruch zwischen Absetzen und Merken)? */
async function flushNotices(io: StationIo, c: Card, posted: (mark: string) => boolean) {
  const file = codexStateFile(io.dataDir, c.repo, c.issue);
  const s = readCodexState(file);
  while (s?.notices.length) {
    const { id, text } = s.notices[0];
    if (!posted(noticeMark(id))) await io.comment(c.repo, c.issue, `${noticeMark(id)}\n${text}`);
    s.notices.shift();
    if (s.ask?.runId === id) s.ask.askedAt = new Date().toISOString();
    writeCodexState(file, s);
  }
}

/** Wie `flushNotices`, aber ein Fehler hält nichts auf: Die Meldung bleibt vorgemerkt. */
async function tryFlushNotices(io: StationIo, c: Card, posted: (mark: string) => boolean = () => false) {
  try { await flushNotices(io, c, posted); }
  catch (e) { io.log("codex:comment-error", { ...c, error: redactProtocol(String(e), []) }); }
}

/** PR der Karte. `many`: Meldung, wenn es mehrere gibt; dann hilft kein Abwarten. Lesefehler wirft sie weiter, der nächste Durchlauf versucht es erneut. */
async function readPull(io: StationIo, repo: string, issue: number): Promise<{ pull?: StackPr; many?: string }> {
  try { return { pull: await io.pull(repo, issue) }; }
  catch (e) {
    if (!(e instanceof PrNotUnique)) throw e;
    return { many: `Zum Zweig ${factoryBranch(issue)} gehören mehrere Pull Requests. Bitte alle bis auf den richtigen schließen.` };
  }
}

// ---------- Berichte ----------

/** Eigener Ordner eines Repos im Berichtsordner */
const ownFolder = (io: StationIo, repo: string) => join(io.config.reportDir, repo.replace("/", "__"));
/** Wo ein Bericht liegen kann: Kommt ein Repo in die Config dazu oder fällt eines weg, wechselt der Ordner. */
const reportFolders = (io: StationIo, repo: string) => [ownFolder(io, repo), io.config.reportDir];
const reportFolder = (io: StationIo, repo: string) => io.manyRepos ? ownFolder(io, repo) : io.config.reportDir;

/** Nächste Runde. Zählt auch Berichte im jeweils anderen Ordner, damit ein weiteres Repo in der Config keine Runde doppelt vergibt. */
function nextRound(io: StationIo, s: CodexState, repo: string, pr: number): number {
  const own = ownFolder(io, repo);
  const inOwn = lstatSync(own, { throwIfNoEntry: false }) ? lastReportRound(own, pr) : 0;
  return Math.max(s.rounds[pr] ?? 0, lastReportRound(io.config.reportDir, pr), inOwn) + 1;
}
function ensureReportFolder(io: StationIo, repo: string): string {
  const dir = reportFolder(io, repo);
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    const parent = lstatSync(io.config.reportDir);
    mkdirSync(dir, { mode: parent.mode & 0o777 });
    if (parent.uid !== process.getuid?.()) chownSync(dir, parent.uid, parent.gid); // Der Betreiber soll seine Berichte lesen können
  }
  return dir;
}
/** Bericht einer verworfenen Prüfung aus der Rundenzählung nehmen. Gelingt das nicht, zählt er mit: Das ist die sichere Seite. */
function setReportAside(io: StationIo, repo: string, run: Live["run"]) {
  if (!io.config.reportDir) return; // Station aus und Ordner nicht mehr bekannt
  const path = join(reportFolder(io, repo), reportName(run.pr, run.round));
  if (!readJobFile(path, 5_000_000)?.includes(`Kopf: ${run.head}`)) return;
  try { renameSync(path, path.replace(/\.txt$/, `.verworfen-${run.runId.slice(-8)}.txt`)); }
  catch (e) { io.log("codex:report-error", { repo, pr: run.pr, round: run.round, code: (e as NodeJS.ErrnoException).code ?? null }); }
}

// ---------- Ablauf ----------

const isolation = (io: StationIo): CodexIsolationConfig =>
  ({ account: io.config.account, codexBin: io.config.codexBin, workRoot: io.config.workRoot, gitAuth: io.gitAuth });

/**
 * Beendet einen Codex, den ein hart beendeter Runner hinterlassen hat, und räumt dessen Checkout weg. false: Es läuft noch etwas, also
 * keine neue Prüfung. Fehlerhafte Angaben blockieren nicht, denn daran scheitert auch die Prüfung selbst, mit Meldung im Issue.
 */
async function clearOrphans(io: StationIo): Promise<boolean> {
  if ([...live.values()].some(isRunning)) return false;
  try {
    if (!await codexRunner.stopOrphans(isolation(io))) {
      io.log("codex:orphan", { warning: "Ein früherer Codex-Lauf ist noch aktiv; bis dahin startet keine Prüfung." });
      return false;
    }
    const failed = await codexRunner.cleanup(isolation(io));
    if (failed.length) io.log("codex:cleanup-error", { runs: failed });
  } catch (e) { io.log("codex:cleanup-error", { error: redactProtocol(String(e), []) }); }
  return true;
}

/** Beginn jedes Durchlaufs: nach dem Runner-Start einmal Reste beseitigen, dann beendete Prüfungen auswerten. */
export async function settleReviews(io: StationIo) {
  if (!recovered.has(io.dataDir) && await clearOrphans(io)) recovered.add(io.dataDir);
  for (const [key, l] of live) {
    if (l.dataDir !== io.dataDir || isRunning(l)) continue;
    try { if (await settle(io, l, l.review.result()!)) forget(key); }
    catch (e) { io.log("codex:settle-retry", { repo: l.repo, issue: l.issue, error: redactProtocol(String(e), l.secrets) }); }
  }
}

/** Wertet eine beendete Prüfung aus. Wirft bei vorübergehenden Fehlern; dann bleibt die Karte gesperrt und der nächste Durchlauf versucht es erneut. */
async function settle(io: StationIo, l: Live, r: CodexReviewResult): Promise<boolean> {
  const { repo, issue, run } = l, file = codexStateFile(io.dataDir, repo, issue);
  const end = (status: CodexRunRecord["status"], reason: string | null) => {
    io.record({ repo, issue, pr: run.pr, headSha: run.head, round: run.round, trigger: run.trigger, runId: run.runId, status,
      reason: reason && redactProtocol(reason, l.secrets), durationMs: r.durationMs, usage: r.usage });
    return true;
  };
  const discard = (why: string) => { if (r.reportPath) setReportAside(io, repo, run); return end("codex-verworfen", why); };

  let s: CodexState | undefined;
  try { s = readCodexState(file); }
  catch (e) { io.log("codex:state-error", { repo, issue, error: (e as Error).message }); return end("codex-verworfen", "Codex-Zustand nicht lesbar"); }
  if (s?.running?.runId !== run.runId) return discard(l.dropped ?? "Codex-Zustand passt nicht zur Prüfung");
  s.running = undefined;
  if (l.dropped === OFF_REASON && run.trigger === "befehl") s.notices.push({ id: run.runId, text: offReviewText() });
  if (l.dropped) { writeCodexState(file, s); return discard(l.dropped); }

  const { pull, many } = await readPull(io, repo, issue);
  if (many) {
    s.notices.push({ id: run.runId, text: notRunText(`${many} Das Ergebnis für ${run.head} wurde verworfen.`) });
    writeCodexState(file, s);
    return discard("Mehrere PRs zum selben Zweig");
  }
  if (pull?.state !== "open" || pull.number !== run.pr) { writeCodexState(file, s); return discard("PR ist nicht mehr offen"); }
  if (pull.sha !== run.head || await io.ref(repo, factoryBranch(issue)) !== run.head) {
    s.notices.push({ id: run.runId, text: notRunText(`Der PR hat seit dem Start der Prüfung einen neuen Kopf. Das Ergebnis für ${run.head} wurde verworfen.`) });
    writeCodexState(file, s);
    return discard("Neuer Kopf während der Prüfung");
  }
  if (r.outcome === "nicht ausgeführt") {
    s.notices.push({ id: run.runId, text: notRunText(redactProtocol(r.detail, l.secrets)) });
    writeCodexState(file, s);
    return end("codex-nicht-ausgefuehrt", `${r.reason}: ${r.detail}`);
  }
  // Runde, Urteil, Meldung und Folgeschritt (Nachtrag oder Rückfrage) in einem Schreibvorgang
  s.rounds[run.pr] = Math.max(s.rounds[run.pr] ?? 0, run.round);
  s.verdict = { pr: run.pr, head: run.head, round: run.round, outcome: r.outcome, report: reportName(run.pr, run.round), runId: run.runId, at: new Date().toISOString() };
  let text = verdictText(s.verdict, r);
  if (r.outcome === "FAIL" && run.round === 1) {
    const findings = readFindings(reportFolders(io, repo), run, l.secrets);
    if (findings === null) text += `\n\n${noFixText("Der Bericht ist nicht lesbar.")}`;
    else {
      planFix(s);
      text += `\n\n### 🔁 Automatischer Nachtrag\n\nDie Karte geht einmal als Änderungswunsch zurück in den Bau, mit diesen Fällen und der Vorgabe „roter Test zuerst“. ` +
        `Danach folgen Abnahme und nächste Prüfrunde.\n\n${quoteFindings(findings)}`;
    }
  } else if (r.outcome !== "PASS") {
    const findings = readFindings(reportFolders(io, repo), run, l.secrets);
    s.ask = { runId: run.runId };
    text += `\n\n${findings === null ? "Der Bericht ist nicht lesbar, Nachbessern ist damit nicht möglich." : quoteFindings(findings)}\n\n${askText}`;
  }
  s.notices.push({ id: run.runId, text });
  writeCodexState(file, s);
  return end(`codex-${r.outcome.toLowerCase() as "pass" | "fail" | "unklar"}`, null);
}

// ---------- Änderungswunsch mit Befunden (#173, #174) ----------

/**
 * Merkt den Änderungswunsch zum letzten Urteil vor; gespeichert wird er mit dem Schreibvorgang des Aufrufers. `note`: Begleittext einer
 * berechtigten Person `by` (`factory-codex-fix`, #174).
 */
export function planFix(s: CodexState, note?: string, by?: string) {
  if (!s.verdict) throw new CodexStateError("Änderungswunsch ohne Urteil");
  const { runId, pr, head, round } = s.verdict;
  s.fix = { runId, pr, head, round, ...(note ? { note } : {}), ...(by ? { by } : {}) };
}

/** Der Bau-Lauf ist nachweislich gestartet: Vormerkung verbraucht. Mehrfach harmlos. */
export function markFixStarted(dataDir: string, c: Card, runId: string) {
  const file = codexStateFile(dataDir, c.repo, c.issue), s = readCodexState(file);
  if (s?.fix?.runId !== runId || s.fix.startedAt) return;
  s.fix.startedAt = new Date().toISOString();
  s.ask = undefined;
  writeCodexState(file, s);
}

export type FixCheck =
  | { kind: "ready"; runId: string; prompt: string }
  /** Vorgemerkt, aber hinfällig: `dropFix` aufrufen. `why`: Meldung im Issue */
  | { kind: "void"; why: string | null }
  /** Schon gestartet, aber der Bericht ist nicht mehr lesbar */
  | { kind: "lost" };

/** Unmittelbar vor dem Bau-Lauf: Gilt der Änderungswunsch noch, und was bekommt der Agent? Wirft bei vorübergehenden Fehlern; dann startet nichts. */
export async function checkFix(io: StationIo, c: Card): Promise<FixCheck> {
  const file = codexStateFile(io.dataDir, c.repo, c.issue), s = readCodexState(file), fix = s?.fix;
  if (!s || !fix) return { kind: "void", why: null };
  if (!fix.startedAt) {
    writeCodexState(file, s); // Ließe sich der Start nachher nicht merken, liefe der Nachtrag mehrfach
    const { pull, many } = await readPull(io, c.repo, c.issue);
    if (many) return { kind: "void", why: many };
    if (pull?.state !== "open" || pull.number !== fix.pr) return { kind: "void", why: pull?.state === "merged" ? null : `PR #${fix.pr} ist nicht mehr offen.` };
    if (pull.sha !== fix.head || await io.ref(c.repo, factoryBranch(c.issue)) !== fix.head) {
      return { kind: "void", why: `Der PR steht nicht mehr auf dem geprüften Kopf ${fix.head}.` };
    }
  }
  const findings = readFindings(reportFolders(io, c.repo), fix, await io.secrets());
  if (findings === null) return fix.startedAt ? { kind: "lost" } : { kind: "void", why: "Der Bericht mit den Befunden fehlt oder ist nicht lesbar." };
  return { kind: "ready", runId: fix.runId, prompt: fixPrompt(fix, findings) };
}

/** Änderungswunsch verwerfen; `why`: Meldung im Issue. `buildAnyway`: Die Karte wird ohne ihn gebaut. */
export async function dropFix(io: StationIo, c: Card, why: string | null, buildAnyway = false) {
  const file = codexStateFile(io.dataDir, c.repo, c.issue), s = readCodexState(file);
  if (!s?.fix) return;
  if (why) s.notices.push({ id: `nachtrag-${s.fix.runId}`, text: buildAnyway ? buildsAnywayText(why, s.fix.by) : s.fix.by ? voidText("Nachbesserung entfällt", harmless(why)) : noFixText(why) });
  io.log("codex:fix-dropped", { ...c, round: s.fix.round, reason: why });
  s.fix = undefined;
  s.ask = undefined;
  writeCodexState(file, s);
  await tryFlushNotices(io, c);
}

/** Gemerkter Stand einer Karte bei ausgeschalteter Station; ein kaputter Zustand gilt dann als keiner. */
export function storedCard(dataDir: string, c: Card): Pick<CodexState, "fix" | "ask"> {
  try { return readCodexState(codexStateFile(dataDir, c.repo, c.issue)) ?? {}; } catch { return {}; }
}

// ---------- Rückfrage ab Runde 2 und bei „unklar“ (#174) ----------

/** Karten eines Repos mit offener Rückfrage, auch geschlossene. Unlesbare Zustände fehlen. */
export const cardsWithAsk = (dataDir: string, repo: string): number[] =>
  cardsWithState(dataDir, repo).filter((n) => !!storedCard(dataDir, { repo, issue: n }).ask);

/** Alle Karten eines Repos mit Zustandsdatei, auch geschlossene. */
export function cardsWithState(dataDir: string, repo: string): number[] {
  const prefix = `${repo.replace("/", "__")}__`;
  let files: string[] = [];
  try { files = readdirSync(join(dataDir, "state")); } catch {}
  return files.filter((f) => f.startsWith(prefix)).map((f) => Number(/^(\d+)\.codex\.json$/.exec(f.slice(prefix.length))?.[1]))
    .filter((n) => n > 0);
}

/** Rückfrage erledigt oder durch einen anderen Status überholt: vergessen. Mehrfach harmlos. */
export function clearAsk(dataDir: string, c: Card) {
  const file = codexStateFile(dataDir, c.repo, c.issue), s = readCodexState(file);
  if (!s?.ask) return;
  s.ask = undefined;
  writeCodexState(file, s);
}

/**
 * Antworten auf eine offene Rückfrage auswerten. `open`: Die Karte ruht weiter. `fix`: Nachbessern ist vorgemerkt. `closed`: Die Karte
 * gehört nach `review`; erst danach `clearAsk` aufrufen. Jede Entscheidung ist samt Meldung gespeichert, bevor etwas sichtbar wird.
 * Wirft bei Lesefehlern; dann ist nichts verbraucht.
 */
export async function answerAsk(io: StationIo, c: Card, replies: AskReply[]): Promise<"open" | "fix" | "closed"> {
  const file = codexStateFile(io.dataDir, c.repo, c.issue), s = readCodexState(file), v = s?.verdict;
  if (!s?.ask || !v || s.ask.done) return "closed";
  const save = async (r: "open" | "fix" | "closed") => {
    writeCodexState(file, s);
    await tryFlushNotices(io, c);
    return r;
  };
  const notice = (text: string) => s.notices.push({ id: `antwort-${crypto.randomUUID()}`, text });
  const planned = isPlanned(s.fix);
  const fresh = replies.filter((r) => !s.handled.includes(r.key));
  /** Zurück ins Review. Was bis hier geschrieben wurde, ist verbraucht und lebt dort nicht wieder auf. */
  const close = (text: string) => {
    s.handled.push(...fresh.map((r) => r.key));
    s.ask!.done = true;
    s.fix = undefined;
    notice(text);
    return save("closed");
  };

  const { pull, many } = await readPull(io, c.repo, c.issue);
  if (pull?.state === "merged") return "open"; // Den Abschluss übernimmt die Pflege des Repos
  const why = many ? many : pull?.state !== "open" || pull.number !== v.pr ? `PR #${v.pr} ist nicht mehr offen. Er muss für beide Zeilen unten erst wieder geöffnet werden.`
    : pull.sha !== v.head || await io.ref(c.repo, factoryBranch(c.issue)) !== v.head ? `Der PR steht nicht mehr auf dem geprüften Kopf ${v.head}.` : null;
  if (why) {
    io.log("codex:ask-void", { ...c, round: v.round, reason: why });
    return close(voidText("Rückfrage zur Codex-Prüfung hinfällig", why));
  }
  const answers = fresh.filter((r) => r.after), decision = askDecision(answers);
  if (!decision) return planned ? "fix" : "open";
  if (decision.kind === "accept" && !planned) {
    io.log("codex:accepted", { ...c, by: decision.by, pr: v.pr, round: v.round, head: v.head });
    return close(acceptedText(v, decision.by));
  }
  s.handled.push(...answers.filter((r) => isAskCommand(r.body)).map((r) => r.key));
  if (decision.kind === "fix") {
    planFix(s, [planned ? s.fix?.note : "", decision.note].filter(Boolean).join("\n\n"), decision.by);
    io.log("codex:fix-requested", { ...c, by: decision.by, pr: v.pr, round: v.round, head: v.head });
    return save("fix");
  }
  s.fix = undefined;
  notice(bothText(v));
  return save("open");
}

/**
 * Ende eines Container-Laufs (aus finish()). Nur eine bestandene Abnahme bei eingeschalteter Station merkt eine Prüfung vor, je Lauf
 * genau einmal; jedes andere Ende verwirft eine alte Vormerkung. `head`: Kopf, den der Runner vor dem Start der Abnahme gelesen hat.
 * `reviewed`: Die Karte steht wieder im Review (auch `unresolved`); ein gestarteter Änderungswunsch ist damit erledigt.
 */
export function noteRunEnd(o: { dataDir: string; repo: string; issue: number; runId: string; accepted: boolean; reviewed: boolean; head: string | null }) {
  const file = codexStateFile(o.dataDir, o.repo, o.issue);
  const s = readCodexState(file) ?? (o.accepted ? emptyState() : undefined);
  if (!s || s.acceptance?.runId === o.runId) return;
  const fixed = o.reviewed && !!s.fix?.startedAt;
  if (fixed) s.fix = undefined;
  const asked = !!s.ask; // Ein neuer Lauf überholt eine Rückfrage (z. B. Status von Hand geändert)
  s.ask = undefined;
  if (!o.accepted) {
    if (!s.due && !fixed && !asked) return;
    s.due = undefined;
  } else {
    s.acceptance = { runId: o.runId, head: o.head };
    s.due = o.head ? { trigger: "abnahme", head: o.head } : undefined;
    if (!o.head) s.notices.push({ id: `abnahme-${o.runId}`, text: notRunText("Der abgenommene Kopf ist nicht festgehalten (Abnahme ohne eingeschaltete Station gestartet oder Zweig nicht lesbar).") });
  }
  writeCodexState(file, s);
}

export type CardStatus = {
  /** Eine Prüfung läuft oder ist noch nicht ausgewertet: kein Job, kein Nachzug, keine Befehle für diese Karte */
  locked: boolean;
  /** Eine Prüfung wartet auf einen Platz. Ein vorgemerkter Nachtrag geht vor: Er bringt ohnehin eine neue Prüfung. */
  due: boolean;
  fix?: CodexFix;
  ask?: CodexAsk;
  /** Schlüssel verbrauchter Befehle */
  handled: string[];
};
/** Prüfung eines früheren Runners abschließen, die niemand mehr auswertet: kein Urteil, keine Runde. `text`: Meldung im Issue */
function endLostRun(io: StationIo, c: Card, s: CodexState, run: Live["run"], text: string | null, status: CodexRunRecord["status"], reason: string) {
  s.running = undefined;
  if (text) s.notices.push({ id: run.runId, text });
  setReportAside(io, c.repo, run);
  writeCodexState(codexStateFile(io.dataDir, c.repo, c.issue), s);
  io.record({ ...c, pr: run.pr, headSha: run.head, round: run.round, trigger: run.trigger, runId: run.runId, status, reason, durationMs: null, usage: null });
}
/**
 * Pflege einer Karte ohne laufenden Container: abgebrochene Prüfung eines früheren Runners melden, Neustart-Befehle übernehmen,
 * Meldungen nachholen. `retries`: Schlüssel gültiger Neustart-Befehle. Wirft `CodexStateError` bei kaputtem Zustand.
 */
export async function prepareCard(io: StationIo, c: Card, o: { retries: string[]; posted: (mark: string) => boolean }): Promise<CardStatus> {
  const file = codexStateFile(io.dataDir, c.repo, c.issue);
  const known = live.has(liveKey(io.dataDir, c));
  let s = readCodexState(file);
  if (s?.running && !known) {
    if (s.running.owner && otherProcessAlive(s.running.owner)) return { locked: true, due: false, handled: s.handled };
    endLostRun(io, c, s, s.running, notRunText("Der Runner wurde während der Prüfung beendet."), "codex-nicht-ausgefuehrt", "abgebrochen: Runner während der Prüfung beendet");
  }
  const fresh = known || s?.ask ? [] : o.retries.filter((k) => !s?.handled.includes(k));
  if (fresh.length) {
    s ??= emptyState();
    s.handled.push(...fresh);
    s.due = { trigger: "befehl", head: null };
    writeCodexState(file, s);
    io.log("codex:retry", { ...c, by: fresh });
  }
  if (s?.notices.length) await tryFlushNotices(io, c, o.posted);
  s = readCodexState(file); // flushNotices merkt sich das Absetzen selbst
  return { locked: known, due: !known && !!s?.due && !isPlanned(s.fix), fix: s?.fix, ask: s?.ask, handled: s?.handled ?? [] };
}

/** Startet die vorgemerkte Prüfung, wenn der PR noch auf dem richtigen Kopf steht, und kehrt sofort zurück. true: Sie läuft. */
export async function startDueReview(io: StationIo, c: Card & { title: string; body: string }): Promise<boolean> {
  const { repo, issue } = c, card = { repo, issue }, file = codexStateFile(io.dataDir, repo, issue);
  try {
    const s = readCodexState(file);
    if (stopping || !s?.due || s.running || !await clearOrphans(io)) return false;
    const { trigger, head } = s.due;
    /** Vormerkung erledigt, ohne dass etwas lief; `why`: Meldung im Issue */
    const giveUp = async (event: string, why: string | null) => {
      s.due = undefined;
      if (why) s.notices.push({ id: `start-${crypto.randomUUID()}`, text: notRunText(why) });
      writeCodexState(file, s);
      io.log("codex:not-started", { ...card, reason: event });
      await flushNotices(io, card, () => false);
      return false;
    };
    const { pull, many } = await readPull(io, repo, issue);
    if (many) return await giveUp("mehrere PRs", many);
    if (pull?.state !== "open") return await giveUp("kein offener PR", trigger === "befehl" ? "Es gibt keinen offenen Pull Request." : null);
    const [branch, baseSha] = [await io.ref(repo, factoryBranch(issue)), await io.ref(repo, pull.base)];
    if (head && (pull.sha !== head || branch !== head)) return await giveUp("neuer Kopf", `Der PR steht nicht mehr auf dem abgenommenen Kopf ${head}.`);
    if (branch !== pull.sha) { io.log("codex:start-retry", { ...card, reason: "PR-Kopf und Zweig weichen noch voneinander ab" }); return false; }
    if (!baseSha) return await giveUp("Zielzweig fehlt", "Der Zielzweig des Pull Requests ist nicht lesbar.");
    let round: number, reportDir: string;
    try { round = nextRound(io, s, repo, pull.number); reportDir = ensureReportFolder(io, repo); }
    catch { return await giveUp("Berichtsordner", "Der Berichtsordner ist nicht lesbar oder nicht beschreibbar."); }
    const secrets = await io.secrets();
    const run = { runId: `codex-${crypto.randomUUID()}`, trigger, pr: pull.number, head: pull.sha, round, startedAt: new Date().toISOString(), owner: ownProcess() };
    rememberStation(io.dataDir, io.config);
    offCleared.delete(io.dataDir);
    // Erst merken, dann starten: Nach einem Abbruch dazwischen gilt die Prüfung als nicht ausgeführt und läuft nie doppelt
    writeCodexState(file, { ...s, due: undefined, verdict: undefined, ask: undefined, running: run });
    if (stopping) return false; // Der nächste Runner meldet sie als abgebrochen
    const review = codexRunner.start({
      pr: run.pr, headSha: run.head, baseSha, round, reportDir, secrets, remote: `https://github.com/${repo}.git`,
      prText: `Pull Request #${run.pr}\n\n${pull.body}`, issueText: `${c.title}\n\n${c.body}`,
      log: (event, data) => io.log(event, { ...card, ...data }),
    }, isolation(io));
    remember(liveKey(io.dataDir, card), { ...card, dataDir: io.dataDir, run, review, secrets, dropped: null });
    return true;
  } catch (e) {
    io.log("codex:start-retry", { ...card, error: redactProtocol(String(e), []) });
    return false;
  }
}

/** Karte fertig: Zustand entfernen und eine laufende Prüfung abbrechen. */
export function forgetCard(dataDir: string, c: Card) {
  dropReview(dataDir, c, "PR gemergt");
  rmSync(codexStateFile(dataDir, c.repo, c.issue), { force: true });
}

// ---------- Station aus (#176) ----------

const offCleared = new Set<string>(); // Datenordner ohne Reste seit der letzten Prüfung
const offProblem = new Map<string, string>(); // zuletzt gemeldet, damit nicht jeder Durchlauf dasselbe ins Log schreibt

/**
 * Beginn jedes Durchlaufs bei ausgeschalteter Station: laufende Prüfungen abbrechen und ohne Urteil abschließen, dann Reste eines hart
 * beendeten Runners beseitigen. Hat es nie eine Prüfung gegeben, liest das nur zwei fehlende Pfade. Kein GitHub-Aufruf. Wirft nie.
 */
export async function shutDownStation(io: StationIo) {
  for (const [key, l] of live) {
    if (l.dataDir !== io.dataDir) continue;
    dropReview(io.dataDir, l, OFF_REASON);
    if (isRunning(l)) continue;
    try { if (await settle(io, l, l.review.result()!)) forget(key); }
    catch (e) { io.log("codex:settle-retry", { repo: l.repo, issue: l.issue, error: redactProtocol(String(e), l.secrets) }); }
  }
  recovered.delete(io.dataDir); // Nach dem Einschalten sucht der Runner wieder selbst
  if (offCleared.has(io.dataDir) || [...live.values()].some(isRunning)) return;
  if (!hasRunFolders(io.config.workRoot)) { offCleared.add(io.dataDir); return; }
  const problem = (event: string, data: Record<string, unknown>) => {
    const text = JSON.stringify([event, data]);
    if (offProblem.get(io.dataDir) !== text) io.log(event, { ...data, workRoot: io.config.workRoot });
    offProblem.set(io.dataDir, text);
  };
  try {
    if (!await codexRunner.stopOrphans(isolation(io))) return problem("codex:orphan", { warning: "Station aus, aber ein früherer Codex-Lauf ist noch aktiv. Der Runner versucht weiter, ihn zu beenden." });
    const failed = await codexRunner.cleanup(isolation(io));
    if (failed.length) return problem("codex:cleanup-error", { runs: failed });
    offCleared.add(io.dataDir);
    offProblem.delete(io.dataDir);
  } catch (e) { problem("codex:cleanup-error", { error: redactProtocol(String(e), []) }); }
}

/**
 * Station aus: Ausstehendes einer Karte verwerfen; Runden und Urteil bleiben. Setzt vorher die Karte nach `review`, wer `back` angibt.
 * Ohne `posted` (Karte gerade nicht offen) wird nichts gemeldet, die Meldung bleibt vorgemerkt. `locked`: Der Abbruch der Prüfung läuft
 * noch oder ein anderer Runner prüft. Wirft `CodexStateError` bei kaputtem Zustand.
 */
export async function retireCard(io: StationIo, c: Card, o: { back: boolean; replies: string[]; posted?: (mark: string) => boolean }): Promise<Pick<CardStatus, "locked" | "fix" | "handled">> {
  const s = readCodexState(codexStateFile(io.dataDir, c.repo, c.issue));
  if (!s) return { locked: false, handled: [] };
  const run = s.running;
  if (live.has(liveKey(io.dataDir, c)) || run?.owner && otherProcessAlive(run.owner)) return { locked: true, handled: s.handled };
  if (run) {
    if (!io.config.workRoot) io.log("codex:cleanup-unknown", { ...c, warning: "Der Arbeitsordner der abgebrochenen Codex-Prüfung ist nicht mehr bekannt. Bitte von Hand aufräumen (docs/codex-pruefstation.md)." });
    endLostRun(io, c, s, run, run.trigger === "befehl" ? offReviewText() : null, "codex-verworfen", OFF_REASON);
  }
  if (retireState(s, o)) {
    writeCodexState(codexStateFile(io.dataDir, c.repo, c.issue), s);
    io.log("codex:retired", { ...c, back: o.back });
  }
  if (s.notices.length && o.posted) await tryFlushNotices(io, c, o.posted);
  return { locked: false, fix: s.fix, handled: s.handled };
}
