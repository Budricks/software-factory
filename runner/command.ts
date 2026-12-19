// Befehlszeilen im Issue (#131): Bestimmte Übergänge löst nur eine eigene Kommentarzeile einer berechtigten Person
// (siehe `isTrusted`) aus, kein gewöhnlicher Kommentar. `factory-resume` setzt einen pausierten Auftrag fort
// (runner/pause.ts), `factory-change` startet im Review einen Änderungswunsch. Rückfragen und Ablehnungen
// beantwortet man weiter mit normalem Text.

/** Änderungswunsch zum offenen PR im Status `review`. */
export const CHANGE_COMMAND = "factory-change";

/** Enthält der Kommentar den Befehl als eigene Zeile (Leerraum drumherum erlaubt)? */
export const hasCommandLine = (body: string, command: string): boolean =>
  body.split(/\r?\n/).some((line) => line.trim() === command);
