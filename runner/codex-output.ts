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
        case "turn.failed":
        case "error": {
          if (e.type === "turn.failed") { completed = false; finalText = null; }
          const failure = e.error ?? e;
          addError(typeof failure === "string" ? failure : failure.message ?? e.message);
          addError(failure.code);
          addError(failure.codex_error_info);
          if (failure !== e) addError(failure.type);
          if (failure.param === "model" && failure.code === "invalid_value") addError("invalid_model");
          break;
        }
      }
    },
    result: () => ({ finalText, completed, errorText, usage: usages.every((u) => u !== null) ? sumUsage(usages).usage : null }),
  };
}

export type Verdict = "PASS" | "FAIL" | "unklar";

/** Nur die letzte Zeile zählt. Auch ein Widerruf nach einem PASS ist damit kein PASS. */
export function parseVerdict(text: string | null): Verdict {
  const last = (text ?? "").split(/[\n\r\v\f\u0085\u2028\u2029]/).findLast(line => line.trimEnd() !== "")?.trimEnd();
  return last === "URTEIL: PASS" ? "PASS" : last === "URTEIL: FAIL" ? "FAIL" : "unklar";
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

/** Nur feste Klassen verlassen den Runner. Eine Modellablehnung löst keinen Zugangswechsel aus. */
export function extraFailure(code: number | null, text: string, dedicatedProfile = false) {
  if (/\b(?:model_not_found|unsupported_model|invalid_model|model_not_supported|model_unavailable)\b/i.test(text)
    || /(?:unsupported|unknown|invalid) model\b|\bmodel\b[^\n]{0,160}\b(?:not (?:supported|available|found|allowed|enabled)|does not exist|unavailable|unsupported)\b/i.test(text)) return "model";
  const kind = classifyCodexFailure(code, text);
  if (dedicatedProfile && kind === "anmeldung") return "access";
  if (/\b(?:usage limit|usage_limit_reached|insufficient_quota|exceeded your current quota)\b/i.test(text)) return "limit";
  if (kind === "anmeldung") return "access";
  if (/disk quota exceeded|no space left on device/i.test(text)) return "storage";
  if (/timed? out|timeout/i.test(text)) return "timeout";
  if (/rate[ _-]limit|\b429\b/i.test(text)) return "rate_limit";
  if (/\b(?:400|422)\b|invalid_request_error|bad request/i.test(text)) return "request";
  if (/\b50[0-4]\b|server_error/i.test(text)) return "api";
  if (kind === "nicht-erreichbar") return "network";
  return code === 0 ? "output" : "process";
}
