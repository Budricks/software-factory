// Rückfrage der Codex-Prüfstation (#174): Texte und Auswertung der Antworten. Zustand und Ablauf stehen in codex-station.ts.
// Ob eine Rückfrage offen ist, sagt allein der Zustand des Runners, nie ein Kommentar.

import type { CodexVerdict } from "./codex-station.ts";
import { CHANGE_COMMAND, CODEX_ACCEPT_COMMAND, CODEX_FIX_COMMAND, CODEX_RETRY_COMMAND, commandFooter, hasCommandLine } from "./command.ts";

/** Offene Rückfrage zum letzten Urteil (`CodexState.verdict`); PR, Kopf und Runde stehen dort. */
export type CodexAsk = {
  /** Kennung der Prüfung; an ihr hängt auch die Meldung im Issue */
  runId: string;
  /** Die Meldung ist abgesetzt. Ersatz für ihre Position im Verlauf, falls sie gelöscht wurde. */
  askedAt?: string;
  /** Erledigt: Es fehlt nur noch der Wechsel des Labels nach `review` */
  done?: true;
};

/** Kommentar einer berechtigten Person seit der letzten Statusmeldung der Factory */
export type AskReply = { key: string; by: string; body: string; /** nach der aktuellen Rückfrage geschrieben */ after: boolean };

export const isAskCommand = (body: string) => hasCommandLine(body, CODEX_FIX_COMMAND) || hasCommandLine(body, CODEX_ACCEPT_COMMAND);

/** Was wollen die neuen Antworten? null: keine gültige Befehlszeile dabei */
export function askDecision(fresh: AskReply[]): { kind: "fix"; by: string; note: string } | { kind: "accept"; by: string } | { kind: "both" } | null {
  const fix = fresh.filter((r) => hasCommandLine(r.body, CODEX_FIX_COMMAND)), accept = fresh.filter((r) => hasCommandLine(r.body, CODEX_ACCEPT_COMMAND));
  if (fix.length && accept.length) return { kind: "both" };
  if (accept.length) return { kind: "accept", by: accept[0].by };
  if (!fix.length) return null;
  const note = fix.map((r) => r.body.split(/\r?\n/).filter((l) => l.trim() !== CODEX_FIX_COMMAND).join("\n").trim()).filter(Boolean).join("\n\n");
  return { kind: "fix", by: fix[0].by, note };
}

const choices = `${commandFooter("Nachbessern, dein Text im selben Kommentar geht als Vorgabe mit:", CODEX_FIX_COMMAND)}\n\n` +
  commandFooter("Befund akzeptieren, die Karte geht ohne PASS zurück nach review:", CODEX_ACCEPT_COMMAND);
const place = (v: CodexVerdict) => `PR #${v.pr} · Runde ${v.round} · Kopf \`${v.head}\``;

export const askText = "### ❓ Wie geht es weiter?\n\nDie Karte ruht, bis eine berechtigte Person einen Kommentar mit genau einer dieser eigenen Zeilen schreibt. " +
  `Andere Kommentare und Befehle starten nichts.\n\n${choices}`;
export const askHint = `ℹ️ Dieser Kommentar startet nichts. Offen ist die Rückfrage der Codex-Prüfung, dafür gelten nur diese eigenen Zeilen in einem neuen Kommentar:\n\n${choices}`;
export const bothText = (v: CodexVerdict) => `### ❓ Nachbessern oder akzeptieren?\n\n${place(v)}\n\nEs liegen beide Befehlszeilen vor. Deshalb startet nichts, und beide gelten als verbraucht. ` +
  `Bitte schreib einen neuen Kommentar mit nur einer davon:\n\n${choices}`;
/** `by` ist ein GitHub-Login; als Code gesetzt, damit keine Erwähnung entsteht */
export const acceptedText = (v: CodexVerdict, by: string) => `### ☑️ Codex-Befund akzeptiert\n\nVon \`${by}\` · ${place(v)} · Urteil: ${v.outcome}\n\n` +
  "Die Karte ist zurück in `review`. Das ist kein PASS, und es startet keine neue Prüfung. Der Merge bleibt bei dir. Andere Kommentare seit der Rückfrage lösen nichts mehr aus.";
/** Die Rückfrage oder das Nachbessern gilt nicht mehr. `why` muss schon wirkungslos sein. */
export const voidText = (title: string, why: string) => `### ℹ️ ${title}\n\n**Grund:** ${why}\n\n\`${CODEX_FIX_COMMAND}\` und \`${CODEX_ACCEPT_COMMAND}\` gelten für diese Rückfrage nicht mehr, ` +
  "frühere Kommentare lösen nichts mehr aus. Die Karte ist ohne PASS und ohne neuen Lauf zurück in `review`.\n\n" +
  `${commandFooter("Den aktuellen Kopf neu prüfen:", CODEX_RETRY_COMMAND)}\n\n${commandFooter("Oder einen Änderungswunsch starten (dazu den Wunsch als Text):", CHANGE_COMMAND)}`;
