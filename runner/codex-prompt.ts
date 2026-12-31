// Auftrag der Codex-Prüfung (#170): Risikoklasse aus dem Karten-Issue und Prompt aus codex-prompt.md. Reine Logik, ohne GitHub.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

export type RiskClass = "A" | "B" | "C";

/**
 * Risikoklasse aus der Zeile `Risikoklasse: X` des Issues (auch fett oder als Listenpunkt). Fehlt sie, steht keine oder mehr
 * als eine Klasse darin oder widersprechen sich mehrere Zeilen, gilt die strengste Klasse C.
 */
export function riskClass(issueBody: string): RiskClass {
  const found = new Set<string>();
  for (const line of issueBody.split(/\r?\n/)) {
    const rest = /^[\s>*_#-]*Risikoklasse(?!\p{L})(.*)$/iu.exec(line)?.[1];
    if (rest === undefined) continue;
    if (!/^[\s*_]*:[\s*_]*(?:Klasse\s+)?[ABC](?![\p{L}\p{N}])/u.test(rest)) return "C";
    for (const m of rest.matchAll(/(?<![\p{L}\p{N}])[ABC](?![\p{L}\p{N}])/gu)) found.add(m[0]);
  }
  return found.size === 1 ? ([...found][0] as RiskClass) : "C";
}

export type CodexPromptInput = {
  pr: number;
  headSha: string;
  baseSha: string;
  risk: RiskClass;
  /** Titel und Beschreibung des PRs */
  prText: string;
  /** Titel und Text des Karten-Issues */
  issueText: string;
  previousReports: { name: string; text: string }[];
};

/** Zufällige Marke für Datenblöcke: Fremder Text kann sie nicht kennen und seinen Block deshalb nicht schließen. */
export const newDataMark = (): string => randomBytes(12).toString("hex");
export const dataBlock = (mark: string, title: string, text: string): string => `DATEN-ANFANG ${mark} ${title}\n${text}\nDATEN-ENDE ${mark}`;

/**
 * Setzt den Prompt zusammen. Fremde Inhalte stehen nur in Datenblöcken mit einer je Prüfung zufälligen Marke: Ein Text aus PR,
 * Issue oder Vorbericht kann seinen Block deshalb nicht schließen. Platzhalter werden in einem Durchgang ersetzt, also nie
 * innerhalb eingesetzter Inhalte.
 */
export function buildCodexPrompt(o: CodexPromptInput): string {
  const marke = newDataMark();
  const block = (title: string, text: string) => dataBlock(marke, title, text);
  const values: Record<string, string> = {
    PR: String(o.pr), KOPF: o.headSha, BASIS: o.baseSha, RISIKOKLASSE: o.risk, MARKE: marke,
    DATEN: [
      block("Pull Request", o.prText),
      block("Karten-Issue", o.issueText),
      ...o.previousReports.map((r) => block(`Vorbericht ${r.name}`, r.text)),
      ...(o.previousReports.length ? [] : ["Vorberichte: keine vorhanden."]),
    ].join("\n\n"),
  };
  const template = readFileSync(new URL("./codex-prompt.md", import.meta.url), "utf8");
  return template.replace(/\{\{([A-Z]+)\}\}/g, (m, name: string) => values[name] ?? m);
}
