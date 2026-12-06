// Konfigurierbare Grenzen eines OpenAI-Laufs (#7). Config `openai.limits`; der Runner gibt sie als nicht-geheime
// Umgebungsvariable OPENAI_LIMITS (JSON) an den Job, image/entrypoint.sh übersetzt sie mit jq in --max-*-Optionen des Arbeiters.
// Beschreibung: docs/openai-betrieb.md (Grenzen eines Laufs)

export type OpenaiLimits = {
  maxSteps?: number;
  maxDurationMinutes?: number;
  toolTimeoutMinutes?: number;
  maxToolOutputChars?: number;
  maxTotalTokens?: number;
  /** 0 = keine Wiederholung */
  maxRetries?: number;
};

export const LIMIT_KEYS = ["maxSteps", "maxDurationMinutes", "toolTimeoutMinutes", "maxToolOutputChars", "maxTotalTokens", "maxRetries"] as const;
/** Gesamtlaufzeit des Arbeiters ohne Config-Angabe (DEFAULT_LIMITS.maxDurationMs in image/openai-worker/worker.ts) */
export const DEFAULT_MAX_DURATION_MINUTES = 80;

/** Prüft `openai.limits`. null = in Ordnung. */
export function validateOpenaiLimits(limits: unknown, jobTimeoutMinutes: number): string | null {
  if (limits === undefined) limits = {};
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) return "`openai.limits` muss ein Objekt sein.";
  const l = limits as Record<string, unknown>;
  for (const k of Object.keys(l)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(k)) return `\`openai.limits.${k}\` ist unbekannt. Erlaubt: ${LIMIT_KEYS.join(", ")}.`;
    const v = l[k];
    const min = k === "maxRetries" ? 0 : 1;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) {
      return `\`openai.limits.${k}\` muss eine ganze Zahl ≥ ${min} sein.`;
    }
  }
  const duration = (l.maxDurationMinutes as number | undefined) ?? DEFAULT_MAX_DURATION_MINUTES;
  if (!(duration < jobTimeoutMinutes)) {
    return `Die Gesamtlaufzeit des OpenAI-Arbeiters (${duration} Minuten, \`openai.limits.maxDurationMinutes\`) muss kleiner als ` +
      `\`jobTimeoutMinutes\` (${jobTimeoutMinutes}) sein, sonst beendet der Runner den Lauf, bevor der Arbeiter ein Ergebnis meldet.`;
  }
  if (l.toolTimeoutMinutes !== undefined && (l.toolTimeoutMinutes as number) > duration) {
    return "`openai.limits.toolTimeoutMinutes` darf nicht größer als die Gesamtlaufzeit sein.";
  }
  return null;
}

/** Wert für OPENAI_LIMITS (nur gesetzte Grenzen; leer = Standardwerte des Arbeiters). Vorher validieren. */
export function limitsEnv(limits: OpenaiLimits | undefined): string | null {
  const picked = Object.fromEntries(LIMIT_KEYS.filter((k) => limits?.[k] !== undefined).map((k) => [k, limits![k]]));
  return Object.keys(picked).length ? JSON.stringify(picked) : null;
}
