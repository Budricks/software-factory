// Befehlszeilen im Issue (#131): Bestimmte Übergänge löst nur eine eigene Kommentarzeile einer berechtigten Person
// (siehe `isTrusted`) aus, kein gewöhnlicher Kommentar. `factory-resume` setzt einen pausierten Auftrag fort
// (runner/pause.ts), `factory-change` startet im Review einen Änderungswunsch, `factory-retry` nach einem
// Fehlschlag einen erneuten Versuch. Rückfragen und Ablehnungen beantwortet man weiter mit normalem Text.

/** Fortsetzung eines pausierten Auftrags (Status `paused`, runner/pause.ts). */
export const RESUME_COMMAND = "factory-resume";

/** Änderungswunsch zum offenen PR im Status `review`. */
export const CHANGE_COMMAND = "factory-change";

/** Erneuter Versuch im Status `failed`. */
export const RETRY_COMMAND = "factory-retry";

/** Codex-Prüfung neu starten (Status `review`, runner/codex-station.ts). */
export const CODEX_RETRY_COMMAND = "factory-codex-retry";

/** Antworten auf die Rückfrage der Codex-Prüfstation (Status `question`, runner/codex-ask.ts): nachbessern oder Befund akzeptieren. */
export const CODEX_FIX_COMMAND = "factory-codex-fix";
export const CODEX_ACCEPT_COMMAND = "factory-codex-accept";

/** Marker der Codex-Prüfstation. Wie der Hinweis keine Statusmeldung: Befehle davor gelten weiter. */
export const CODEX_MARK = "<!-- software-factory:codex -->";

/**
 * Marker des Hinweises auf eine fehlende Befehlszeile. Der Hinweis ist keine Statusmeldung: Er setzt den Stand
 * „Kommentare seit der letzten Factory-Meldung“ nicht zurück und zählt nicht als Lauf.
 */
export const HINT_MARK = "<!-- software-factory:hinweis -->";

/** Betriebsrückfrage zum Stapel, keine Statusmeldung und kein Laufbeginn. */
export const STACK_QUESTION_MARK = "<!-- software-factory:stack-question -->";

/** Hinweis plus Befehl als eigene Zeile (Codeblock). Eine Befehlszeile im Codeblock zählt wie jede eigene Zeile. */
export const commandFooter = (hint: string, command: string): string => `_${hint}_\n\n\`\`\`\n${command}\n\`\`\``;

/** Fußzeile für Meldungen, die in `failed` enden. */
export const retryFooter = (hint: string): string => commandFooter(hint, RETRY_COMMAND);

/**
 * Antwort der Factory auf einen Kommentar ohne nötige Befehlszeile (Status `review` bzw. `failed`): nennt die Zeile,
 * die einen neuen Lauf startet. Kein Lauf, kein Statuswechsel.
 */
export const missingCommandHint = (status: "review" | "failed"): string => status === "review"
  ? `ℹ️ Dieser Kommentar startet keinen neuen Lauf, die Factory ändert am Pull Request nichts.\n\n` +
    commandFooter("Für einen Änderungswunsch schreib einen Kommentar mit dieser eigenen Zeile (dazu den Wunsch als Text):", CHANGE_COMMAND)
  : `ℹ️ Dieser Kommentar startet keinen neuen Versuch.\n\n` +
    commandFooter("Für einen neuen Versuch schreib einen Kommentar mit dieser eigenen Zeile (Hinweise gern als Text dazu):", RETRY_COMMAND);

/**
 * Antwort der Factory im Status `review`, wenn es keinen offenen Pull Request mehr gibt (z. B. ohne Merge geschlossen):
 * `factory-change` liefe ins Leere, deshalb kein Rat dazu. Kein Lauf, kein Statuswechsel.
 */
export const noOpenPrHint = (): string =>
  `ℹ️ Kein offener Pull Request – PR wieder öffnen oder neues Issue anlegen.\n\n` +
  `_Ohne offenen Pull Request startet die Factory keinen Änderungswunsch, auch nicht mit \`${CHANGE_COMMAND}\`._`;

/** Enthält der Kommentar den Befehl als eigene Zeile (Leerraum drumherum erlaubt)? */
export const hasCommandLine = (body: string, command: string): boolean =>
  body.split(/\r?\n/).some((line) => line.trim() === command);
