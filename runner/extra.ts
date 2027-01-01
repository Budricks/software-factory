import { GitHubPaused } from "./github-limit.ts";
import type { AccessEntry } from "./access.ts";
import type { ProviderId } from "./provider.ts";

export const EXTRA_ID = "openai-abo";
export const isModelName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value);
type Source = { target: string; issue: number; repo: string; commit: string; path: string };
export type ExtraConfig = { enabled?: boolean; repos?: string[]; maxParallel?: number; dedicatedProfile?: boolean; sources?: Source[] };

export function validateExtra(cfg?: ExtraConfig) {
  if (cfg?.dedicatedProfile !== undefined && typeof cfg.dedicatedProfile !== "boolean") throw Error("Ungültiges Profil.");
  if (cfg?.sources === undefined) return;
  const project = (v: unknown) => typeof v === "string" && /^[a-z\d][a-z\d-]*\/[a-z\d][\w.-]*$/i.test(v);
  if (!Array.isArray(cfg.sources) || cfg.sources.some(s => !s || !project(s.target) || !project(s.repo)
    || !Number.isSafeInteger(s.issue) || s.issue < 1 || typeof s.commit !== "string" || !/^[a-f0-9]{40}$/.test(s.commit)
    || typeof s.path !== "string" || !/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:md|txt)$/.test(s.path))) {
    throw Error("Ungültige Quellenfreigabe in access.extra.sources.");
  }
}

export async function assertPrivateSource(repo: string, api: (path: string) => Promise<any>) {
  const info = await api("repos/" + repo);
  if (info?.full_name !== repo || info?.private !== true || info?.visibility !== "private") throw Error();
}

/** Nur benannte Dokumente des festgelegten Commits. Keine Verweise aus Prompt, Container oder Modell auswerten. */
export async function extraSources(cfg: ExtraConfig | undefined, target: string, issue: number, api: (path: string) => Promise<any>) {
  validateExtra(cfg);
  const selected = cfg?.sources?.filter(s => s.target === target && s.issue === issue) ?? [];
  if (!selected.length) return [];
  if (selected.length > 8 || cfg?.enabled !== true || !Array.isArray(cfg.repos) || !cfg.repos.includes(target)) throw Error();
  const docs = [];
  let total = 0;
  for (const { repo, commit, path } of selected) {
    const root = "repos/" + repo;
    await assertPrivateSource(repo, api);
    const tree = await api(root + "/git/trees/" + commit + "?recursive=1");
    if (tree?.truncated !== false || !Array.isArray(tree.tree)) throw Error();
    const file = tree.tree.find((entry: { path: string }) => entry.path === path);
    if (file?.type !== "blob" || !["100644", "100755"].includes(file.mode) || !/^[a-f0-9]{40}$/.test(file.sha)
      || !Number.isSafeInteger(file.size) || file.size < 1 || (total += file.size) > 160_000) throw Error();
    const blob = await api(root + "/git/blobs/" + file.sha);
    if (blob?.sha !== file.sha || blob.encoding !== "base64" || typeof blob.content !== "string") throw Error();
    const bytes = Buffer.from(blob.content, "base64");
    if (bytes.length !== file.size || bytes.toString("base64") !== blob.content.replace(/\s/g, "")) throw Error();
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!body.trim() || body.includes("\0")) throw Error();
    await assertPrivateSource(repo, api);
    docs.push({ repo, commit, path, body });
  }
  return docs;
}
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
    } catch (e) { if (e instanceof GitHubPaused) throw e; /* Sonst nur reguläre Zugänge. */ }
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
