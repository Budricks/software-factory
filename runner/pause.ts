// Pausierte Aufträge (#8, US-11): Ist beim Anbieter das Guthaben bzw. Kontingent erschöpft (`errorKind: "budget"`),
// geht der Auftrag nicht auf „Fehlgeschlagen“, sondern in den wartenden Status `paused` (Label `factory:paused`).
// Kein automatischer Anbieterwechsel, keine automatische Fortsetzung, auch nicht durch beliebige Kommentare.
// Weiter geht es nur, wenn eine berechtigte Person (siehe `isTrusted`) einen Kommentar mit der eigenen Zeile
// `factory-resume` schreibt; die Factory protokolliert die Fortsetzung mit einem eigenen Kommentar (Marker `resumed:<phase>`).
// Hier stehen nur reine Entscheidungen und Texte, damit sie ohne GitHub und Docker testbar sind.

import type { ErrorKind } from "./provider.ts";
import { hasCommandLine } from "./command.ts";

export const PAUSED_STAGE = "paused";
export const RESUME_COMMAND = "factory-resume";

type Phase = "check" | "build" | "accept";
type Comment = { author: { login: string } | null; body: string; createdAt: string };

const PHASE_NAME: Record<Phase, string> = { check: "Prüfung", build: "Umsetzung", accept: "Abnahme" };

/** Wohin ein fehlgeschlagener Lauf geht. `runnerReason` = der Runner hat den Lauf selbst beendet (z. B. Zeitlimit). */
export function failureStage(result: { errorKind?: ErrorKind }, runnerReason?: string): "paused" | "failed" {
  return !runnerReason && result.errorKind === "budget" ? "paused" : "failed";
}

/** Enthält der Kommentar `factory-resume` als eigene Zeile (runner/command.ts)? */
export const hasResumeCommand = (body: string): boolean => hasCommandLine(body, RESUME_COMMAND);

/** `logged` = die Fortsetzung ist schon im Issue protokolliert (Marker `resumed:<phase>`), kein zweiter Kommentar. */
export type PausedDecision = { action: "wait" } | { action: "resume"; phase: Phase; by: string; at: string; logged: boolean };

/**
 * Was mit einem pausierten Auftrag geschieht.
 * `trustedSincePause` = Kommentare berechtigter Personen nach dem letzten Factory-Kommentar (`humanCommentsSinceFactory`),
 * `marker` = letzter Factory-Marker (`paused:<phase>`, oder `resumed:<phase>`, wenn nach dem Protokoll der Start scheiterte).
 * Ohne ausdrücklichen Befehl wird gewartet.
 */
export function decidePaused(trustedSincePause: Comment[], marker: { status?: string; phase?: string } | null): PausedDecision {
  const phase = (["check", "build", "accept"] as const).find((p) => p === marker?.phase) ?? "build";
  if (marker?.status === "resumed") return { action: "resume", phase, by: "", at: "", logged: true };
  const cmd = trustedSincePause.find((c) => hasResumeCommand(c.body));
  if (!cmd) return { action: "wait" };
  return { action: "resume", phase, by: cmd.author?.login ?? "", at: cmd.createdAt, logged: false };
}

/** Kommentar beim Pausieren. `detail` muss bereits geschwärzt sein. */
export function pauseNotice(phase: Phase, providerLabel: string, detail: string, cascade = false): string {
  if (cascade) return `### ⏸️ Auftrag pausiert: alle Zugänge erschöpft\n\n` +
    `Für die ${PHASE_NAME[phase]} ist zurzeit kein Zugang der Zugangs-Kaskade verfügbar. ` +
    `Nach Limit-Reset oder nach dem Aufladen und Löschen einer Budgetmarke kann eine berechtigte Person dieselbe Phase mit ` +
    `\`${RESUME_COMMAND}\` auf einer eigenen Kommentarzeile fortsetzen. Die Factory setzt nicht automatisch fort.`;
  return `### ⏸️ Auftrag pausiert: Guthaben bzw. Kontingent beim Anbieter erschöpft\n\n` +
    `Die ${PHASE_NAME[phase]} mit **${providerLabel}** wurde abgebrochen, weil der Anbieter das Guthaben bzw. Kontingent als erschöpft meldet.\n\n` +
    (detail ? "Meldung:\n```\n" + detail.replace(/```/g, "'''").trim() + "\n```\n\n" : "") +
    `Die Factory macht **keinen automatischen Anbieterwechsel** und setzt den Auftrag **nicht automatisch** fort ` +
    `– auch nicht nach einem gewöhnlichen Kommentar.\n\n` +
    `Zum Fortsetzen: Guthaben bzw. Limit beim Anbieter klären, dann als berechtigte Person einen Kommentar mit dieser eigenen Zeile schreiben:\n\n` +
    "```\n" + RESUME_COMMAND + "\n```\n\n" +
    `Die Factory setzt dann die ${PHASE_NAME[phase]} mit demselben Anbieter fort und vermerkt das hier.`;
}

/** Protokoll-Kommentar der Fortsetzung. */
export function resumeNotice(d: { by: string; at: string; phase: Phase }, cascade = false): string {
  return `### ▶️ Auftrag fortgesetzt\n\n\`${d.by}\` hat am ${d.at} mit \`${RESUME_COMMAND}\` die Fortsetzung ausgelöst. ` +
    `Die Factory setzt die ${PHASE_NAME[d.phase]} (\`${d.phase}\`) ${cascade ? "mit einem verfügbaren Zugang der Kaskade" : "mit demselben Anbieter"} fort.`;
}
