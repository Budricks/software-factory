// Technische Prüftore für OpenAI-Läufe (#11). Reine Funktionen; main.ts holt die Werte von GitHub.
//
// Beim Start hält der Runner den Hash des Issue-Texts (Spec) und den SHA des Standardzweigs fest; nach dem Lauf vergleicht
// finish() beides und prüft, dass der Pull Request weder gemergt ist noch Auto-Merge hat. Das ERKENNT Verstöße nachträglich,
// verhindert sie aber nicht: Der Job hat ein GitHub-Token mit Schreibrechten. Ein Verstoß lässt den Lauf fehlschlagen;
// zurückgedreht wird nichts automatisch, ein Mensch prüft.

import { createHash } from "node:crypto";

export type GuardStart = { issueBodyHash: string; defaultBranch: string; defaultSha: string; baseBranch?: string; baseSha?: string };
export type GuardNow = {
  issueBody: string;
  defaultSha: string;
  baseSha?: string;
  /** null = kein Pull Request für den Branch des Auftrags */
  pr: { mergedAt: string | null; autoMergeRequest: unknown } | null;
};

export const hashText = (text: string): string => createHash("sha256").update(text ?? "", "utf8").digest("hex");

/** Verstöße als lesbare Meldung; null = alle Tore bestanden. */
export function checkGuards(start: GuardStart, now: GuardNow): string | null {
  const problems: string[] = [];
  if (hashText(now.issueBody) !== start.issueBodyHash) problems.push("Der Issue-Text (Spec) wurde während des Laufs geändert.");
  if (now.defaultSha !== start.defaultSha) {
    problems.push(`Auf den Standardzweig \`${start.defaultBranch}\` wurde während des Laufs gepusht ` +
      `(\`${start.defaultSha.slice(0, 7)}\` → \`${(now.defaultSha || "unbekannt").slice(0, 7)}\`).`);
  }
  // GitHubs PR-Metadaten (mergedBy, mergedAt usw.) belegen beim geteilten Login keinen menschlichen Merge.
  // Ohne vertrauenswürdigen Nachweis bleibt das Standardzweig-Tor auch im Stapel unverändert aktiv.
  if (start.baseBranch && now.baseSha !== start.baseSha) {
    problems.push(`Der Basiszweig \`${start.baseBranch}\` hat sich während des Laufs geändert ` +
      `(\`${start.baseSha?.slice(0, 7)}\` → \`${(now.baseSha || "unbekannt").slice(0, 7)}\`).`);
  }
  if (now.pr?.mergedAt) problems.push("Der Pull Request wurde gemergt.");
  if (now.pr?.autoMergeRequest) problems.push("Für den Pull Request wurde Auto-Merge eingeschaltet.");
  if (problems.length === 0) return null;
  return `Prüftor verletzt (OpenAI-Lauf): ${problems.join(" ")} Nichts wurde automatisch zurückgedreht – bitte prüfen.`;
}
