// Verbrauchsausweis (#10): Verbrauch eines Laufs anbieterunabhängig normalisieren, über Aufrufe und
// Wiederaufnahmen summieren und – nur mit einer vom Betreiber konfigurierten Preistabelle – Kosten schätzen.
// Grundsatz: Was der Anbieter nicht meldet, ist null (unbekannt), nie 0. Beschreibung: docs/providers.md

/**
 * Normalisierter Verbrauch. Zählweise einheitlich für alle Anbieter:
 * - `inputTokens` = gesamte Eingabe, INKLUSIVE aus dem Cache gelesener und in den Cache geschriebener Tokens
 *   (`cachedInputTokens` und `cacheWriteTokens` sind Anteile davon),
 * - `outputTokens` = gesamte Ausgabe, INKLUSIVE Reasoning (`reasoningTokens` ist ein Anteil davon),
 * - `totalTokens` = Eingabe + Ausgabe (bzw. wie vom Anbieter gemeldet).
 */
export type Usage = {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
};

export const USAGE_FIELDS = ["inputTokens", "cachedInputTokens", "cacheWriteTokens", "outputTokens", "reasoningTokens", "totalTokens"] as const;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const add = (...xs: (number | null)[]): number | null => (xs.every((x) => x !== null) ? (xs as number[]).reduce((a, b) => a + b, 0) : null);

/** `usage` einer Antwort der OpenAI Responses API. OpenAI zählt gecachte Tokens in `input_tokens` mit, Reasoning in `output_tokens`. */
export function fromResponsesUsage(raw: unknown): Usage | null {
  const u = obj(raw);
  if (!u) return null;
  const input = num(u.input_tokens), output = num(u.output_tokens);
  if (input === null && output === null) return null;
  return {
    inputTokens: input,
    cachedInputTokens: num(obj(u.input_tokens_details)?.cached_tokens),
    cacheWriteTokens: null, // meldet die Responses API nicht
    outputTokens: output,
    reasoningTokens: num(obj(u.output_tokens_details)?.reasoning_tokens),
    totalTokens: num(u.total_tokens) ?? add(input, output),
  };
}

/**
 * `usage` aus `turn.completed` von `codex exec --json` (OpenAI-Zählweise). Codex beginnt mit Nullen und schreibt sie auch dann, wenn
 * der Dienst keinen Verbrauch gemeldet hat: Eine Null bei Eingabe oder Ausgabe heißt deshalb „unbekannt“.
 */
export function fromCodexUsage(raw: unknown): Usage | null {
  const u = obj(raw);
  if (!u) return null;
  const input = num(u.input_tokens) || null, output = num(u.output_tokens) || null;
  if (input === null && output === null) return null;
  return {
    inputTokens: input, cachedInputTokens: num(u.cached_input_tokens), cacheWriteTokens: num(u.cache_write_input_tokens),
    outputTokens: output, reasoningTokens: num(u.reasoning_output_tokens), totalTokens: add(input, output),
  };
}

/** `usage` aus dem Ergebnis von Claude Code (stream-json). Claude zählt Cache-Lesen/-Schreiben NICHT in `input_tokens` mit. */
export function fromClaudeUsage(raw: unknown): Usage | null {
  const u = obj(raw);
  if (!u) return null;
  const plain = num(u.input_tokens), output = num(u.output_tokens);
  if (plain === null && output === null) return null;
  const cached = num(u.cache_read_input_tokens), write = num(u.cache_creation_input_tokens);
  const input = add(plain, cached, write); // fehlt ein Anteil, wäre die Summe zu klein → unbekannt
  return { inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: write, outputTokens: output, reasoningTokens: null, totalTokens: add(input, output) };
}

/** Tokenfelder je Modell in `modelUsage` einer Claude-Ergebniszeile (kumuliert über alle Runden des Aufrufs). */
const MODEL_USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"] as const;

/**
 * Verbrauch einer Claude-Ergebniszeile aus `modelUsage`, summiert über alle Modelle (#86; gleiche Regel wie die Gesamtzeile
 * des Bau-Workflows in image/entrypoint.sh). `usage` der Zeile gilt nur für die letzte Runde und ist kein Ersatz.
 * Ein Feld ist nur gesetzt, wenn jedes Modell es meldet, sonst null. `missing`: fehlende Feldnamen (`modelUsage`,
 * `modelUsage.<feld>`) für die Lückenangabe; leer = vollständig.
 */
export function fromClaudeModelUsage(raw: unknown): { usage: Usage | null; missing: string[] } {
  const models = obj(raw) ? Object.values(raw as Record<string, unknown>) : [];
  if (models.length === 0) return { usage: null, missing: ["modelUsage"] };
  const sum = (k: string) => add(...models.map((m) => num(obj(m)?.[k])));
  const [input, output, read, write] = MODEL_USAGE_FIELDS.map(sum);
  return {
    usage: fromClaudeUsage({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write }),
    missing: MODEL_USAGE_FIELDS.filter((_, i) => [input, output, read, write][i] === null).map((k) => `modelUsage.${k}`),
  };
}

/** `usage` aus `openai-result.json` des OpenAI-Arbeiters (dort schon über alle Aufrufe summiert, OpenAI-Zählweise). */
export function fromWorkerUsage(raw: unknown): Usage | null {
  const u = obj(raw);
  if (!u) return null;
  const input = num(u.inputTokens), output = num(u.outputTokens);
  if (input === null && output === null) return null;
  return {
    inputTokens: input, cachedInputTokens: num(u.cacheReadTokens), cacheWriteTokens: num(u.cacheWriteTokens),
    outputTokens: output, reasoningTokens: num(u.reasoningTokens), totalTokens: num(u.totalTokens) ?? add(input, output),
  };
}

/** Summe mehrerer Verbrauchsangaben (Aufrufe eines Laufs oder Läufe eines Auftrags). */
export type UsageSum = {
  /** Summe der bekannten Werte je Feld; Feld null, wenn kein Teil es gemeldet hat; insgesamt null, wenn nichts bekannt ist */
  usage: Usage | null;
  /** false, sobald ein Teil unbekannt ist oder ein Feld nur von einem Teil gemeldet wurde (die Summe ist dann eine Untergrenze) */
  complete: boolean;
  parts: number;
  unknownParts: number;
};

export function sumUsage(list: (Usage | null | undefined)[], incomplete: boolean[] = []): UsageSum {
  const known = list.filter((u): u is Usage => !!u);
  // Teile, die selbst nur eine Untergrenze sind (z. B. OpenAI-Lauf mit einem Aufruf ohne Verbrauch, usageComplete: false)
  const partial = list.filter((u, i) => !!u && incomplete[i] === true).length;
  const unknownParts = list.length - known.length + partial;
  if (known.length === 0) return { usage: null, complete: false, parts: list.length, unknownParts };
  let complete = unknownParts === 0;
  const usage = {} as Usage;
  for (const f of USAGE_FIELDS) {
    const reported = known.map((u) => num(u[f])).filter((v): v is number => v !== null);
    // Ein Feld, das kein Teil meldet (z. B. Reasoning bei Claude), bleibt unbekannt, macht die Summe aber nicht unvollständig
    if (reported.length > 0 && reported.length < known.length) complete = false;
    usage[f] = reported.length ? reported.reduce((a, b) => a + b, 0) : null;
  }
  return { usage, complete, parts: list.length, unknownParts };
}

/**
 * Preis eines Modells in USD je 1 Mio. Tokens, vom Betreiber in der Config gepflegt (`pricing`).
 * Ohne `source` (z. B. URL der Preisseite) und `date` (Stand) wird der Eintrag nicht verwendet: keine Preise ohne Beleg.
 */
export type ModelPrice = {
  inputPerMTok: number;
  /** Preis für aus dem Cache gelesene Eingabe. Fehlt er, wird bei gecachter Eingabe nicht geschätzt. */
  cachedInputPerMTok?: number;
  /** Preis für das Schreiben in den Cache (Claude). Fehlt er, wird bei Cache-Schreiben nicht geschätzt. */
  cacheWritePerMTok?: number;
  /** Ausgabe einschließlich Reasoning */
  outputPerMTok: number;
  source: string;
  date: string;
};
export type Pricing = Record<string, ModelPrice>;

export type CostEstimate = { costEstimateUsd: number; priceModel: string; priceSource: string; priceDate: string };

const validPrice = (p: unknown): p is ModelPrice => {
  const o = obj(p);
  return !!o && num(o.inputPerMTok) !== null && num(o.outputPerMTok) !== null
    && typeof o.source === "string" && o.source.trim() !== "" && typeof o.date === "string" && o.date.trim() !== ""
    && (o.cachedInputPerMTok === undefined || num(o.cachedInputPerMTok) !== null)
    && (o.cacheWritePerMTok === undefined || num(o.cacheWritePerMTok) !== null);
};

/**
 * Geschätzte Kosten eines Laufs aus seinem Verbrauch und der Preistabelle des Betreibers.
 * `models`: Kandidaten in Reihenfolge (gemeldetes, dann angefordertes Modell); der erste mit gültigem Eintrag zählt.
 * null (unbekannt), sobald Tabelle, Eintrag oder ein benötigter Verbrauchswert fehlt – es wird nie geraten.
 * Eine Schätzung ist keine Abrechnung: tatsächlich gemeldete Kosten stehen getrennt in `costUsd`.
 */
export function estimateCost(usage: Usage | null, models: (string | null | undefined)[], pricing: Pricing | undefined): CostEstimate | null {
  if (!usage || !pricing) return null;
  const model = models.find((m): m is string => !!m && Object.hasOwn(pricing, m) && validPrice(pricing[m]));
  if (!model) return null;
  const p = pricing[model];
  const { inputTokens: input, outputTokens: output, cachedInputTokens: cached } = usage;
  if (input === null || output === null || cached === null) return null;
  const write = usage.cacheWriteTokens ?? 0; // OpenAI meldet kein Cache-Schreiben; dort steckt nichts davon in der Eingabe
  if (usage.cacheWriteTokens === null && p.cacheWritePerMTok !== undefined) return null;
  if (cached > 0 && p.cachedInputPerMTok === undefined) return null;
  if (write > 0 && p.cacheWritePerMTok === undefined) return null;
  const plain = input - cached - write;
  if (plain < 0) return null;
  const usd = (plain * p.inputPerMTok + cached * (p.cachedInputPerMTok ?? 0) + write * (p.cacheWritePerMTok ?? 0) + output * p.outputPerMTok) / 1_000_000;
  return { costEstimateUsd: Math.round(usd * 1e6) / 1e6, priceModel: model, priceSource: p.source, priceDate: p.date };
}

/** Summe von Beträgen (z. B. gemeldete Kosten je Lauf). Unbekannt bleibt unbekannt; Teilsummen sind als unvollständig markiert. */
export function sumKnown(values: (number | null | undefined)[]): { value: number | null; complete: boolean } {
  const known = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return { value: known.length ? known.reduce((a, b) => a + b, 0) : null, complete: known.length > 0 && known.length === values.length };
}
