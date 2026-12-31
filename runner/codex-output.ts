// Ausgabe von `codex exec --json` auswerten (#170): Abschlussantwort, Verbrauch, Urteil und Fehlerart. Reine Logik.
// Format laut openai/codex, codex-rs/exec/src/exec_events.rs (Stand cfbdbdc, 28.12.2026): eine JSON-Zeile je Ereignis.

import { fromCodexUsage, sumUsage, type Usage } from "./usage.ts";

const ERROR_TEXT_MAX = 64_000;

export type CodexOutput = {
  /** Abschlussantwort des letzten Durchgangs; null, wenn sie fehlt oder nicht sicher bestimmbar ist */
  finalText: string | null;
  /** true nur, wenn der letzte Durchgang mit `turn.completed` endete */
  completed: boolean;
  usage: Usage | null;
  /** Fehlermeldungen aus `error` und `turn.failed`, nur zur Einordnung; nie ungeschwärzt ausgeben */
  errorText: string;
};

/** Nimmt Zeilen einzeln an, damit große Befehlsausgaben nicht im Speicher bleiben. */
export function codexOutputReader(): { line: (line: string | null) => void; result: () => CodexOutput } {
  let finalText: string | null = null, completed = false, errorText = "";
  const usages: (Usage | null)[] = [];
  const addError = (m: unknown) => { if (typeof m === "string") errorText = `${errorText}\n${m}`.slice(-ERROR_TEXT_MAX); };
  return {
    /** null steht für eine überlange Zeile */
    line(line) {
      if (line !== null && line.trim() === "") return;
      let e: any = null;
      try { e = JSON.parse(line ?? ""); } catch {}
      // Unlesbare Zeile: Sie könnte die eigentliche Abschlussantwort sein, eine frühere Meldung zählt dann nicht mehr.
      if (e === null || typeof e !== "object") { finalText = null; return; }
      switch (e.type) {
        case "turn.started": finalText = null; completed = false; break;
        case "item.completed":
          if (e.item?.type !== "agent_message") break;
          // Wie Codex selbst: Die letzte Meldung ist die Abschlussantwort. Als Zwischenstand oder Teilantwort gekennzeichnete zählen nicht.
          finalText = typeof e.item.text === "string" && (e.item.phase == null || e.item.phase === "final_answer") ? e.item.text : null;
          break;
        case "turn.completed": completed = true; usages.push(fromCodexUsage(e.usage)); break;
        case "turn.failed": completed = false; finalText = null; addError(e.error?.message); break;
        case "error": addError(e.message); break;
      }
    },
    result: () => ({ finalText, completed, errorText, usage: usages.every((u) => u !== null) ? sumUsage(usages).usage : null }),
  };
}

export type Verdict = "PASS" | "FAIL" | "unklar";

/**
 * Urteil aus der Abschlussantwort: genau eine Zeile, die exakt `URTEIL: PASS` oder `URTEIL: FAIL` lautet. Jede weitere Zeile, die
 * wie ein Urteil aussieht (andere Schreibweise, Formatierung, Zitat, im Satz), macht das Ergebnis unklar.
 */
export function parseVerdict(text: string | null): Verdict {
  const like = (text ?? "").split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
    .filter((l) => /^\P{L}*urteil(?!\p{L})|urteil\P{L}*[:=]|urteil.*(?:pass|fail)/iu.test(l.normalize("NFKC")));
  if (like.length !== 1) return "unklar";
  return like[0] === "URTEIL: PASS" ? "PASS" : like[0] === "URTEIL: FAIL" ? "FAIL" : "unklar";
}

export type CodexFailure = "nicht-installiert" | "anmeldung" | "kontingent" | "nicht-erreichbar" | "exit-code";

/**
 * Fehlerart eines Laufs mit Exit-Code ungleich 0. Codex kennt dafür nur Exit-Code 1, die Ursache steht nur im Text. Die Einordnung
 * bestimmt allein die Meldung an den Betreiber, nie das Ergebnis.
 */
export function classifyCodexFailure(code: number | null, text: string): CodexFailure {
  if (code === 126 || code === 127) return "nicht-installiert"; // Shell bzw. Startprogramm: nicht ausführbar / nicht gefunden
  if (/not logged in|codex login|sign in again|refresh token|401 unauthorized/i.test(text)) return "anmeldung";
  if (/usage limit|quota/i.test(text)) return "kontingent";
  if (/stream disconnected|error sending request|connection (?:failed|refused|reset)|dns error|timed out|50[234] /i.test(text)) return "nicht-erreichbar";
  return "exit-code";
}
