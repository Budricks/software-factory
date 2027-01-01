// Ein Runner hat genau ein GitHub-Kontingent. Die Frist gilt auch für spätere
// Polls und nach Neustart, unabhängig von Repository, Karte und Modellanbieter.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Ausschließlich der erste Headerblock von gh api --include ist vertrauenswürdig.
// GraphQL kann auch mit HTTP 200 scheitern. Dann muss zusätzlich der Fehlertyp stimmen.
export function githubResponse(out: string, graphql: boolean) {
  const match = /^HTTP\/[\d.]+ (\d{3})\b[^\n]*\n(?:[^\r\n][^\n]*\n)*\r?\n/.exec(out);
  if (!match) return { body: out };
  const headers = match[0], status = Number(match[1]), body = out.slice(headers.length);
  const empty = /^x-ratelimit-remaining:[ \t]*0[ \t]*\r?$/im.test(headers);
  const retry = /^retry-after:[ \t]*([^\r\n]+)/im.exec(headers)?.[1].trim();
  const after = retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000
    : retry && /^[A-Za-z]{3}, /.test(retry) ? Date.parse(retry) : NaN;
  const hasRetry = Number.isFinite(after) && after <= 8.64e15 && (after > Date.now() || /^0+$/.test(retry ?? ""));
  if (status === 200 && graphql && (empty || hasRetry)) {
    try {
      const errors = JSON.parse(body)?.errors;
      if (!Array.isArray(errors) || !errors.some(e => e?.type === "RATE_LIMITED")) return { body };
    } catch { return { body }; }
  } else if (status !== 429 && !(status === 403 && (empty || hasRetry))) return { body };
  const reset = empty ? Number(/^x-ratelimit-reset:[ \t]*(\d+)[ \t]*\r?$/im.exec(headers)?.[1]) * 1000 : 0;
  return { body, hint: hasRetry ? after : reset > Date.now() && reset <= 8.64e15 ? reset : 0 };
}

export class GitHubPaused extends Error {
  readonly pause?: Pause;
  constructor(pause?: Pause) { super("GitHub rate limit – der Runner wartet"); this.pause = pause; }
}
export type Pause = { status: "waiting"; reason: "github-rate-limit"; attempt: number; until: string };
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
  check() { if (this.paused) throw new GitHubPaused(this.state); }

  pause(hint: number) {
    const attempt = this.paused ? this.state!.attempt : (this.state?.attempt ?? 0) + 1;
    const backoff = Math.min(3600, 60 * 2 ** (attempt - 1));
    const deadline = hint || Date.now() + backoff * 1000;
    const until = new Date(this.paused ? Math.max(deadline, Date.parse(this.state!.until)) : deadline).toISOString();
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
