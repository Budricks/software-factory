// Rückweg beim Abschalten der Codex-Prüfstation (#176): Was wird aus dem gemerkten Zustand einer Karte, und was steht dazu im Issue?
// Runden und Urteil bleiben, alles noch Ausstehende entfällt. Ablauf und Speichern stehen in codex-station.ts, die Label setzt main.ts.

import { isPlanned } from "./codex-fix.ts";
import type { CodexState } from "./codex-station.ts";
import { CHANGE_COMMAND, CODEX_FIX_COMMAND, CODEX_RETRY_COMMAND, commandFooter } from "./command.ts";

export const OFF_REASON = "Station abgeschaltet";

const offText = (title: string, lines: string[]) => `### ℹ️ ${title}\n\nDie Codex-Prüfstation ist ausgeschaltet oder ihre Angaben in der Config sind ungültig. ${lines.join("\n\n")}\n\n` +
  commandFooter("Für einen Änderungswunsch schreib im Status review einen neuen Kommentar mit dieser eigenen Zeile (dazu den Wunsch als Text):", CHANGE_COMMAND);

/** Eine mit `factory-codex-retry` verlangte Prüfung entfällt oder wurde abgebrochen. */
export const offReviewText = () => offText("Codex-Prüfung entfällt", [`Die mit \`${CODEX_RETRY_COMMAND}\` verlangte Prüfung liefert deshalb kein Ergebnis. ` +
  "Das ist kein PASS und zählt nicht als Runde. Nach dem Einschalten startet sie nur mit einem neuen Kommentar."]);
/** Rückfrage bei nicht lesbarem Zustand */
export const offUnreadableText = () => offText("Rückfrage der Codex-Prüfung entfällt", ["Ihr gespeicherter Zustand ist nicht lesbar. " +
  "Die Karte ist ohne PASS und ohne neuen Lauf zurück in `review`. Kommentare vor dieser Meldung lösen nichts mehr aus."]);

/**
 * Verwirft alles Ausstehende im Zustand `s` und merkt höchstens eine Meldung dazu vor. Eine laufende Prüfung muss schon beendet sein.
 * `back`: Die Karte steht (wieder) in `review`. `replies`: Schlüssel der Kommentare während einer Rückfrage; sie gelten als verbraucht.
 * Liefert, ob sich etwas geändert hat.
 */
export function retireState(s: CodexState, o: { back: boolean; replies: string[] }): boolean {
  const { due, ask } = s, fix = isPlanned(s.fix) ? s.fix : undefined;
  if (!due && !ask && !fix) return false;
  s.due = undefined;
  s.ask = undefined;
  if (fix) s.fix = undefined;
  if (ask) s.handled.push(...o.replies.filter((k) => !s.handled.includes(k)));
  const open = ask && !ask.done && (o.back || fix);
  if (!open && !fix) {
    if (due?.trigger === "befehl") s.notices.push({ id: `aus-${crypto.randomUUID()}`, text: offReviewText() });
    return true;
  }
  // Eine noch nicht abgesetzte Rückfrage oder Ankündigung wäre jetzt falsch. Urteil und Bericht stehen in der Meldung unten.
  const runId = ask?.runId ?? fix?.runId;
  s.notices = s.notices.filter((n) => n.id !== runId);
  const v = s.verdict, lines = [
    ...(v ? [`Letztes Urteil: ${v.outcome}, PR #${v.pr}, Runde ${v.round}, Kopf \`${v.head}\`, Bericht \`${v.report}\`. Runde und Urteil bleiben gespeichert.`] : []),
    fix?.by ? `Das von \`${fix.by}\` mit \`${CODEX_FIX_COMMAND}\` beauftragte Nachbessern war noch nicht gestartet und entfällt.`
      : fix ? "Der angekündigte automatische Nachtrag war noch nicht gestartet und entfällt. Ein Änderungswunsch, der schon vorliegt, startet ohne die Codex-Befunde."
      : "Die Rückfrage, ob nachgebessert oder akzeptiert wird, entfällt.",
    ...(due?.trigger === "befehl" ? [`Auch die mit \`${CODEX_RETRY_COMMAND}\` verlangte Prüfung entfällt.`] : []),
    ...(o.back ? ["Die Karte ist ohne neuen Lauf in `review`."] : []),
    ...(ask ? ["Kommentare vor dieser Meldung lösen nichts mehr aus."] : []),
  ];
  s.notices.push({ id: `aus-${runId}`, text: offText(fix ? "Nachbesserung aus der Codex-Prüfung entfällt" : "Rückfrage der Codex-Prüfung entfällt", lines) });
  return true;
}
