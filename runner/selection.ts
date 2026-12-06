// Anbieterwahl je Auftrag (#6). Reine Funktionen, ohne GitHub und Docker; main.ts ruft sie vor jedem Start auf.
//
// Format (eigene Zeilen im Issue-Text oder in einem Kommentar einer berechtigten Person, vor dem ersten Lauf):
//   factory-provider: openai
//   factory-model: <modell>        (optional, nur für openai, muss auf der Allowlist stehen)
// Festgehalten wird die Auswahl über einen Bestätigungskommentar der Factory (Marker PROVIDER_MARK) mit der Zeile
// `provider=<id> model=<m>` und zusätzlich im Runner-Zustand. Beschreibung: docs/providers.md

import { getProvider, isProviderId, type Env, type ProviderSelection } from "./provider.ts";
import type { Config } from "./main.ts";

type Comment = { author: { login: string } | null; body: string; createdAt?: string };
type IssueLike = { body: string; author?: { login: string } | null; comments: Comment[] };

export const PROVIDER_MARK = "<!-- software-factory:provider -->";
/** Zusatzmarke im Fehlerkommentar einer abgelehnten Anbieterwahl: Der Auftrag hat dann noch nicht begonnen. */
export const PROVIDER_ERROR_MARK = "<!-- software-factory:provider:error -->";
const CLAIMED_MARK = "<!-- software-factory:claimed -->";
const ANY_MARK = "<!-- software-factory:";

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const LINE_RE = /^\s*factory-(provider|model)\s*:(.*)$/i;

/** Angaben aus einem Text: nur eigene Zeilen, nicht in Code-Blöcken. Werte unverändert (Anbieter kleingeschrieben). */
export function parseSelectionLines(text: string): { providers: string[]; models: string[] } {
  const providers: string[] = [];
  const models: string[] = [];
  let fenced = false;
  for (const line of (text ?? "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const m = line.match(LINE_RE);
    if (!m) continue;
    const value = m[2].trim();
    if (m[1].toLowerCase() === "provider") providers.push(value.toLowerCase());
    else models.push(value);
  }
  return { providers, models };
}

export type Validation = { ok: true; sel: ProviderSelection | null } | { ok: false; error: string };

/** Prüft alle Angaben zusammen. sel = null: keine Angabe (Claude wie bisher). */
export function validateRequests(cfg: Config, sources: { providers: string[]; models: string[] }[]): Validation {
  const providers = [...new Set(sources.flatMap((s) => s.providers))];
  const models = [...new Set(sources.flatMap((s) => s.models))];
  if (providers.length === 0 && models.length === 0) return { ok: true, sel: null };
  if (providers.length > 1) return { ok: false, error: `Widersprüchliche Anbieterangaben: ${providers.map((p) => `\`${p || "(leer)"}\``).join(", ")}.` };
  if (models.length > 1) return { ok: false, error: `Widersprüchliche Modellangaben: ${models.map((m) => `\`${m || "(leer)"}\``).join(", ")}.` };
  if (providers.length === 0) return { ok: false, error: "`factory-model` ohne `factory-provider` angegeben." };
  const [provider] = providers;
  if (!/^[a-z0-9-]+$/.test(provider)) return { ok: false, error: `Anbieterangabe \`${provider || "(leer)"}\` ist ungültig.` };
  if (!isProviderId(provider)) return { ok: false, error: `Unbekannter Anbieter \`${provider}\`. Erlaubt: \`claude\`, \`openai\`.` };
  return checkSelection(cfg, { provider, ...(models.length ? { model: models[0] } : {}) });
}

/** Prüft eine (auch schon festgehaltene) Auswahl gegen die aktuelle Config und ergänzt das Standardmodell. */
function checkSelection(cfg: Config, sel: ProviderSelection): Validation {
  if (sel.model !== undefined && !MODEL_RE.test(sel.model)) return { ok: false, error: `Modellangabe \`${sel.model || "(leer)"}\` ist ungültig.` };
  if (sel.provider === "claude") {
    // Claude-Modelle bleiben Sache der Config (bisherige Regeln); eine Modellwahl im Issue gibt es nur für openai
    if (sel.model !== undefined) return { ok: false, error: "`factory-model` ist nur für openai vorgesehen; Claude nutzt das Modell aus der Config." };
    return { ok: true, sel: { provider: "claude" } };
  }
  const allowed = cfg.openai?.models ?? [];
  if (allowed.length === 0) return { ok: false, error: "In der Config sind keine OpenAI-Modelle freigegeben (`openai.models`)." };
  const model = sel.model ?? cfg.openai?.defaultModel;
  if (!model) return { ok: false, error: "In der Config ist kein OpenAI-Standardmodell gesetzt (`openai.defaultModel`)." };
  if (!allowed.includes(model)) {
    return { ok: false, error: sel.model === undefined
      ? `Das OpenAI-Standardmodell \`${model}\` steht nicht in \`openai.models\`.`
      : `Das Modell \`${model}\` ist nicht freigegeben. Freigegeben: ${allowed.map((m) => `\`${m}\``).join(", ")}.` };
  }
  return { ok: true, sel: { provider: "openai", model } };
}

/** Text des Bestätigungskommentars (ohne Marker). Die letzte Zeile ist maschinenlesbar. */
export function confirmationBody(sel: ProviderSelection): string {
  const what = sel.provider === "openai" ? `**OpenAI**, Modell \`${sel.model}\`` : "**Claude** (Modell aus der Config)";
  return `### Anbieter festgelegt\n\nDieser Auftrag läuft in allen Phasen mit ${what}. ` +
    `Spätere Angaben in Kommentaren oder Labels ändern das nicht.\n\n` +
    `provider=${sel.provider}${sel.model ? ` model=${sel.model}` : ""}`;
}

/** Liest die Auswahl aus einem Bestätigungskommentar. null = kein lesbarer Bestätigungskommentar. */
export function parseConfirmation(body: string): ProviderSelection | null {
  if (!body.includes(PROVIDER_MARK)) return null;
  const m = body.match(/^provider=([a-z0-9-]+)(?: model=(\S+))?\s*$/m);
  if (!m || !isProviderId(m[1])) return null;
  return m[2] ? { provider: m[1], model: m[2] } : { provider: m[1] };
}

export type SelectionContext = {
  cfg: Config;
  env: Env;
  /** Status des Issues (Label factory:<status>) vor dem Start */
  status: string;
  state: { selection?: ProviderSelection };
  trusted: (login: string) => boolean;
  isFactory: (c: Comment) => boolean;
};

export type Decision =
  | { kind: "run"; sel: ProviderSelection; confirm: boolean }
  | { kind: "error"; message: string };

/**
 * Welcher Anbieter für den nächsten Lauf gilt. Reihenfolge:
 * 1. Im Runner festgehaltene Auswahl (eigene Datei, bleibt bis zum Abschluss „done“; gewinnt gegen jeden Kommentar)
 * 2. Bestätigungskommentar der Factory, aber nur wenn er vor dem ersten Lauf liegt (spätere könnte der Job gepostet haben)
 * 3. Auftrag hat schon begonnen → Altauftrag → Claude wie bisher
 * 4. Neuer Auftrag → Angaben berechtigter Personen auswerten
 * Danach immer: Zugang des gewählten Anbieters prüfen. Fehler → kein Start, kein Fallback.
 */
export function decideSelection(ctx: SelectionContext, issue: IssueLike): Decision {
  const factory = issue.comments.filter(ctx.isFactory);
  let sel: ProviderSelection | null = null;
  let confirm = false;
  // Der Job arbeitet mit dem Token des Factory-Logins und könnte selbst einen Bestätigungskommentar posten.
  // Deshalb zählt eine Bestätigung nur, wenn sie vor dem ersten Lauf liegt, d. h. vor dem ersten sonstigen
  // Factory-Statuskommentar (claimed, question, failed, …; abgelehnte Anbieterwahl zählt nicht als Lauf).
  const firstRun = factory.findIndex((c) => !c.body.includes(PROVIDER_MARK) && !c.body.includes(PROVIDER_ERROR_MARK));
  const earlyConfirmation = factory.find((c, i) => c.body.includes(PROVIDER_MARK) && (firstRun < 0 || i < firstRun));
  const anyConfirmation = factory.some((c) => c.body.includes(PROVIDER_MARK));
  if (ctx.state.selection) {
    // Festgehaltener Wert des Runners gewinnt gegen jeden Kommentar; Bestätigung nur nachholen, wenn noch keine da ist
    sel = ctx.state.selection;
    confirm = !anyConfirmation;
  } else if (earlyConfirmation) {
    sel = parseConfirmation(earlyConfirmation.body);
    if (!sel) return { kind: "error", message: "Der Bestätigungskommentar zur Anbieterwahl ist nicht lesbar." };
  } else {
    const claimed = factory.some((c) => c.body.includes(CLAIMED_MARK));
    const selectionRejected = factory.some((c) => c.body.includes(PROVIDER_ERROR_MARK));
    const begun = claimed || (ctx.status !== "new" && !selectionRejected);
    if (!begun) {
      const sources = [];
      if (issue.author?.login && ctx.trusted(issue.author.login)) sources.push(parseSelectionLines(issue.body));
      for (const c of issue.comments) {
        if (ctx.isFactory(c) || c.body.includes(ANY_MARK) || !ctx.trusted(c.author?.login ?? "")) continue;
        sources.push(parseSelectionLines(c.body));
      }
      const v = validateRequests(ctx.cfg, sources);
      if (!v.ok) return { kind: "error", message: v.error };
      if (v.sel) { sel = v.sel; confirm = true; }
    }
  }
  if (sel) {
    const v = checkSelection(ctx.cfg, sel);
    if (!v.ok) return { kind: "error", message: v.error };
    sel = v.sel!;
  } else {
    sel = { provider: "claude" };
  }
  const access = getProvider(sel.provider).checkAccess(ctx.env, ctx.cfg);
  if (access) return { kind: "error", message: `Zugang für den gewählten Anbieter fehlt: ${access}` };
  return { kind: "run", sel, confirm };
}
