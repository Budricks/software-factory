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

/** Fußzeile für Meldungen, die in `failed` enden: Hinweis plus Befehl als eigene Zeile (Codeblock). */
export const retryFooter = (hint: string): string => `_${hint}_\n\n\`\`\`\n${RETRY_COMMAND}\n\`\`\``;

/** Enthält der Kommentar den Befehl als eigene Zeile (Leerraum drumherum erlaubt)? */
export const hasCommandLine = (body: string, command: string): boolean =>
  body.split(/\r?\n/).some((line) => line.trim() === command);
