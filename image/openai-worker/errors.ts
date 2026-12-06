// Fehlerklassen der Responses API (#8): Was wird wiederholt, was nicht, und mit welcher Fehlerart endet der Lauf.
//
// Belege (offizielle Doku, abgerufen am 2026-12-06):
// - https://developers.openai.com/api/docs/guides/error-codes
//   401 (Invalid Authentication / Incorrect API key / IP not authorized), 403 (Country, region, or territory not supported),
//   429 Rate-Limit („follow Retry-After when present, and otherwise use exponential backoff with jitter“), 429 `slow_down`
//   (type `rate_limit_error`), 429 Budget: `credit_balance_exhausted`, `organization_spend_limit_exceeded`,
//   `project_spend_limit_exceeded`, `api_key_spend_limit_exceeded`, `organization_usage_limit_exceeded`
//   („Retrying won't restore access“); `insufficient_quota` nur als mögliches `error.type` für Abrechnungsfehler;
//   500 server error („Retry after a brief wait“), 503 `server_is_overloaded` (type `service_unavailable_error`).
// - https://developers.openai.com/api/docs/guides/rate-limits
//   `Retry-After`: „The minimum number of seconds to wait before retrying a temporary rate-limit error, when present.“
//   „Don't retry quota, billing, or other errors that require you to take action.“; Versuche und Gesamtzeit begrenzen.
// Nicht auf diesen Seiten dokumentiert, aber in der Praxis geliefert und deshalb zusätzlich erkannt:
// `insufficient_quota` als `error.code`, `rate_limit_exceeded`, `model_not_found`, `invalid_api_key`.

export type ErrorKind = "access" | "budget" | "model" | "request" | "rate_limit" | "api" | "timeout" | "other";
export type Classified = { kind: ErrorKind; retry: boolean; label: string };

/** Guthaben/Kontingent erschöpft: nie wiederholen, Auftrag pausieren. */
export const BUDGET_CODES = new Set([
  "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded",
]);

type ApiErrorBody = { message?: unknown; type?: unknown; code?: unknown; param?: unknown } | null | undefined;

export function classifyHttpError(status: number, err: ApiErrorBody): Classified {
  const code = typeof err?.code === "string" ? err.code : "";
  const type = typeof err?.type === "string" ? err.type : "";
  const isModel = code === "model_not_found" || err?.param === "model";
  if (status === 401) return { kind: "access", retry: false, label: "Zugang abgelehnt – OpenAI-Schlüssel ungültig, widerrufen oder nicht berechtigt" };
  if (status === 403) return { kind: "access", retry: false, label: "Keine Berechtigung für diese Anfrage (Projekt, Region oder Modellfreigabe)" };
  if (status === 429 && (BUDGET_CODES.has(code) || BUDGET_CODES.has(type))) {
    return { kind: "budget", retry: false, label: "Guthaben/Kontingent bei OpenAI erschöpft" };
  }
  if (status === 429) return { kind: "rate_limit", retry: true, label: "Rate-Limit erreicht" };
  if ((status === 400 || status === 404) && isModel) return { kind: "model", retry: false, label: "Modell unbekannt oder nicht verfügbar" };
  if (status === 408 || status === 409 || status >= 500) return { kind: "api", retry: true, label: "Vorübergehender Serverfehler" };
  return { kind: "request", retry: false, label: "Ungültige Anfrage" };
}

/**
 * Wartezeit aus `Retry-After` (Sekunden oder HTTP-Datum) in ms; null, wenn fehlt oder ungültig.
 * Nur `Retry-After` ist in der Doku beschrieben; `retry-after-ms` wird bewusst nicht ausgewertet.
 */
export function retryAfterMs(value: string | null, now: number): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/** Exponentieller Backoff mit Jitter: Stufe base·2^n (gedeckelt), Wartezeit zufällig in [Stufe/2, Stufe]. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const step = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(step / 2 + (step / 2) * random());
}

const SCRUBBED = "[Schlüssel entfernt]";

/** Entfernt den eigenen Schlüssel und alles, was wie ein OpenAI-Schlüssel aussieht (z. B. vom Server zurückgespiegelt). */
export function scrub(text: string, apiKey: string): string {
  let t = text;
  if (apiKey && apiKey.length >= 8) t = t.split(apiKey).join(SCRUBBED);
  return t.replace(/\bsk-[A-Za-z0-9_*-]{8,}/g, SCRUBBED);
}
