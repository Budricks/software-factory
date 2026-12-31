import type { AccessEntry } from "./access.ts";
import type { ProviderId } from "./provider.ts";

export const EXTRA_ID = "openai-abo";
export const isModelName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value);
export type ExtraConfig = { enabled?: boolean; repos?: string[]; maxParallel?: number };
export function extraParallelism(value = 1): number {
  if (!Number.isInteger(value) || value < 1 || value > 6) {
    throw new Error("access.extra.maxParallel muss eine ganze Zahl von 1 bis 6 sein.");
  }
  return value;
}
export type ExtraEntry = { id: typeof EXTRA_ID; provider: "openai"; extra: true; keyFile?: never; oauthTokenFile?: never };
export const isExtra = (entry?: AccessEntry): entry is ExtraEntry => entry?.id === EXTRA_ID && entry.extra === true;
export const preferredAccess = (entries: AccessEntry[], provider: ProviderId) =>
  entries.find(e => !isExtra(e) && e.provider === provider);

// Kein Cache: Umbenennung, Sichtbarkeitswechsel und fehlende Rechte sperren den nächsten Start.
export async function eligibleAccess(entries: AccessEntry[], config: ExtraConfig | undefined, repo: string,
  lookup: () => Promise<unknown>): Promise<AccessEntry[]> {
  if (!entries.some(isExtra)) return entries;
  if (config?.enabled === true && Array.isArray(config.repos) && config.repos.includes(repo)
      && /^[a-z\d][a-z\d-]*\/[\w.-]+$/i.test(repo)) {
    try {
      const info = await lookup() as { full_name?: string; private?: boolean; visibility?: string };
      if (info?.full_name === repo && info.private === true && info.visibility === "private") return entries;
    } catch { /* Ohne Nachweis bleibt nur die reguläre Liste. */ }
  }
  return entries.filter(e => !isExtra(e));
}

// Die Uhrzeit ohne Datum meint das nächste Auftreten in Ortszeit.
export function extraReset(message: string, now: number): number {
  const fallback = now + 86_400_000;
  const raw = /(?:try again|resets?|retry)(?:\s+(?:at|on|after))?[:\s]+([^\n]+)/i.exec(message)?.[1]?.split(/,?\s+(?:request id|trace id)\b/i)[0].trim();
  if (!raw) return fallback;
  const time = /^(\d{1,2}):(\d{2})\s*([ap]m)?[.!]?$/i.exec(raw);
  if (time) {
    let hours = Number(time[1]);
    const minutes = Number(time[2]);
    if (minutes > 59 || hours > 23 || time[3] && (hours < 1 || hours > 12)) return fallback;
    if (time[3]) hours = hours % 12 + (/pm/i.test(time[3]) ? 12 : 0);
    const d = new Date(now);
    d.setHours(hours, minutes, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const dated = raw.replace(/\s+at\s+/i, " ").replace(/(\d)(?:st|nd|rd|th)\b/i, "$1").replace(/[.!]$/, "");
  const iso = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?$/i.exec(dated);
  if (iso) {
    const [, year, month, day, hour, minute] = iso.map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59) return fallback;
  } else {
    const named = /^([a-z]+) (\d{1,2}),? (\d{4}) (\d{1,2}):(\d\d)(?:\s*[ap]m)?$/i.exec(dated);
    if (!named) return fallback;
    const reset = new Date(dated);
    if (reset.getDate() !== Number(named[2]) || reset.getFullYear() !== Number(named[3])) return fallback;
  }
  const reset = Date.parse(dated);
  return reset > now ? reset : fallback;
}
