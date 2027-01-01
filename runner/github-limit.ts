// Ein Runner hat genau ein GitHub-Kontingent. Die Frist gilt auch für spätere
// Polls und nach Neustart, unabhängig von Repository, Karte und Modellanbieter.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const limit = /\brate[ _-]?limit(?:ed|ing)?\b|abuse detection|submitted too quickly|\bHTTP(?:\/[\d.]+)? 429\b|\b429 Too Many Requests\b/i;
export const isThrottled = (e: unknown) => limit.test(String(e));

// Nur Fehlermeldungen auswerten, nie Issue-Texte in erfolgreichen Antworten.
export function githubResponse(out: string, err: string, failed: boolean, graphql: boolean) {
  const headers = /^HTTP\/[\d.]+ \d{3}[^\n]*\n(?:[^\r\n][^\n]*\n)*\r?\n/.exec(out)?.[0] ?? "";
  const body = out.slice(headers.length);
  let message = failed ? err + "\n" + body : "";
  if (graphql || failed) {
    try {
      const json = JSON.parse(body);
      message = [err, failed && json?.message, ...(json?.errors ?? []).map((e: { type?: string; message?: string }) =>
        e?.type + " " + e?.message)].join("\n");
    } catch { /* gh liefert bei Fehlern auch Klartext */ }
  }
  const throttled = isThrottled(message) || /^HTTP\/\S+ 429\b/i.test(headers) ||
    (failed && /^(?:retry-after:|x-ratelimit-remaining:\s*0\s*$)/im.test(headers));
  return { body, hint: throttled ? waitUntil(headers + "\n" + message) : undefined };
}

function waitUntil(text: string): number {
  const retry = /^retry-after:\s*([^\r\n]+)/im.exec(text)?.[1].trim();
  const after = retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry ?? "");
  const reset = /^x-ratelimit-remaining:\s*0\s*$/im.test(text)
    ? Number(/^x-ratelimit-reset:\s*(\d+)/im.exec(text)?.[1]) * 1000 : 0;
  return Math.max(...[after, reset, 0].filter(t => Number.isFinite(t) && t <= 8.64e15));
}

// Unvertrauenswürdige Jobausgabe: Nur konkrete GitHub-Diagnosen gelten.
// Kein Retry-After aus Containertext übernehmen, nur aus der eigenen gh-Antwort.
export function jobLimit(text: string) {
  const diagnostic = /^(?:(?:gh|GraphQL|GitHub(?: API)?):\s*)+(?:API rate limit (?:already )?exceeded|You have (?:exceeded (?:a |the )?(?:secondary )?rate limit|submitted too quickly|triggered an abuse detection mechanism)|HTTP 429|429 Too Many Requests|RATE_LIMITED)\b/i;
  return text.split(/\r?\n/).some(line => diagnostic.test(line.trim()) ||
    /^(?:gh|GraphQL|GitHub(?: API)?):.*\(HTTP 429\)$/i.test(line.trim()) ||
    /^API rate limit (?:already )?exceeded for user ID\b/i.test(line.trim())) ? 0 : undefined;
}

export class GitHubPaused extends Error {
  constructor() { super("GitHub rate limit – der Runner wartet"); }
}
type Pause = { status: "waiting"; reason: "github-rate-limit"; attempt: number; until: string };
export class GitHubLimit {
  readonly file: string;
  state?: Pause;
  readonly dir: string;
  readonly log: (event: string, data: Record<string, unknown>) => void;

  constructor(dir: string, log: (event: string, data: Record<string, unknown>) => void) {
    this.dir = dir;
    this.log = log;
    this.file = join(dir, "github-pause.json");
    try { this.state = JSON.parse(readFileSync(this.file, "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }

  get paused() { return !!this.state && Date.parse(this.state.until) > Date.now(); }
  check() { if (this.paused) throw new GitHubPaused(); }

  pauseForJob(finishedAt: string) {
    if (this.state && Date.parse(finishedAt) <= Date.parse(this.state.until)) return this.state;
    return this.pause(0);
  }

  pause(hint: number) {
    const attempt = this.paused ? this.state!.attempt : (this.state?.attempt ?? 0) + 1;
    const backoff = Math.min(3600, 60 * 2 ** (attempt - 1));
    const until = new Date(Math.max(hint, this.paused ? Date.parse(this.state!.until) : Date.now() + backoff * 1000)).toISOString();
    if (this.state?.until === until) return this.state;
    const state: Pause = this.state = { status: "waiting", reason: "github-rate-limit", attempt, until };
    this.log("github:paused", state);
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
    mkdirSync(join(this.dir, "runs"), { recursive: true });
    writeFileSync(join(this.dir, "runs", "github-pause.json"), JSON.stringify(state), { mode: 0o600 });
    return state;
  }

  // Einzelne erfolgreiche Abfragen dürfen die nächste Eskalationsstufe nicht zurücksetzen.
  completedPoll() {
    if (!this.state || this.paused) return;
    rmSync(this.file, { force: true });
    const data = { ...this.state, status: "resumed", resumedAt: new Date(Date.now()).toISOString() };
    this.log("github:resumed", data);
    this.state = undefined;
    writeFileSync(join(this.dir, "runs", "github-pause.json"), JSON.stringify(data), { mode: 0o600 });
  }
}
