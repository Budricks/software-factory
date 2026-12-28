import { factoryBranch, isSha, type StackPr } from "./stack.ts";
export type Gh = (args: string[]) => Promise<string>;

export async function stackRef(gh: Gh, repo: string, branch: string): Promise<string | undefined> {
  try {
    const sha = (await gh(["api", `repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "--jq", ".object.sha"])).trim();
    if (!isSha(sha)) throw Error("Ungültiger GitHub-Zweigstand");
    return sha;
  } catch (e) { if (/HTTP 404\b/.test(String(e))) return; throw e; }
}

async function factoryPrs(gh: Gh, repo: string, n: number): Promise<StackPr[]> {
  const head = factoryBranch(n);
  const prs = JSON.parse(await gh(["api", `repos/${repo}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${repo.split("/")[0]}:${head}`)}`]));
  if (!Array.isArray(prs) || prs.length >= 100) throw Error("PR-Liste nicht eindeutig");
  return prs.map((p) => {
    if (p.head?.ref !== head) throw Error("PR-Kopf passt nicht zum Factory-Zweig");
    return parsePr(p, repo);
  });
}

function parsePr(p: any, repo: string, allowExternalHead = false): StackPr {
  const externalHead = p.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase();
  if (!Number.isSafeInteger(p.number) || p.number <= 0 || typeof p.head?.ref !== "string" || !p.head.ref || !isSha(p.head.sha) ||
      (!allowExternalHead && externalHead) || p.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
      typeof p.base.ref !== "string" || !p.base.ref || !["closed", "open"].includes(p.state) ||
      (p.body != null && typeof p.body !== "string")) throw Error("PR gehört nicht eindeutig zu diesem Repo und Zweig");
  return { number: p.number, head: p.head.ref, sha: p.head.sha, base: p.base.ref, state: p.merged_at ? "merged" : p.state,
    mergeSha: p.merged_at && isSha(p.merge_commit_sha) ? p.merge_commit_sha : undefined, body: p.body ?? "", ...(externalHead ? { externalHead } : {}) };
}

function uniquePr(prs: StackPr[]): StackPr | undefined {
  // Geschlossene Alt-PRs haben keinen Vorrang vor einem offenen oder gemergten PR.
  const relevant = prs.filter((p) => p.state !== "closed");
  const candidates = relevant.length ? relevant : prs;
  if (candidates.length > 1) throw Error("Mehrere zugeordnete PRs");
  return candidates[0];
}

// Für den eigenen schreibbaren Folge-Zweig gilt weiterhin ausschließlich der Factory-Kopf.
export async function stackPr(gh: Gh, repo: string, n: number): Promise<StackPr | undefined> {
  return uniquePr(await factoryPrs(gh, repo, n));
}

export async function predecessorPr(gh: Gh, repo: string, n: number, closedBy?: number): Promise<StackPr | undefined> {
  if (closedBy !== undefined) {
    // GitHubs ClosedEvent verknüpft die Karte auch bei mehreren Schließreferenzen im PR-Text eindeutig.
    const raw = JSON.parse(await gh(["api", `repos/${repo}/pulls/${closedBy}`]));
    if (raw.number !== closedBy) throw Error("Schließender PR nicht eindeutig");
    const closer = parsePr(raw, repo, true);
    if (closer.state === "merged") return closer;
  }
  const prs = await factoryPrs(gh, repo, n);
  const references = new Set<number>();
  for (let page = 1; ; page++) {
    const events = JSON.parse(await gh(["api", `repos/${repo}/issues/${n}/timeline?per_page=100&page=${page}`]));
    if (!Array.isArray(events) || events.length > 100) throw Error("Vorgänger-Timeline nicht vollständig prüfbar");
    for (const event of events) {
      const source = event.event === "cross-referenced" ? event.source?.issue : undefined;
      const number = source?.number;
      if (!Number.isSafeInteger(number) || number <= 0 || prs.some((p) => p.number === number)) continue;
      // Nur Referenzen aus PRs desselben Repos. Niemals eine URL aus einem Ereignis aufrufen.
      if (source.pull_request?.url?.toLowerCase() === `https://api.github.com/repos/${repo.toLowerCase()}/pulls/${number}`) references.add(number);
    }
    if (references.size > 20) throw Error("Zu viele PR-Verweise auf den Vorgänger");
    if (events.length < 100) break;
  }
  if (references.size > 20) throw Error("Zu viele PR-Verweise auf den Vorgänger");
  for (const number of references) {
    const candidate = JSON.parse(await gh(["api", `repos/${repo}/pulls/${number}`]));
    if (candidate.number !== number) throw Error("PR-Nummer passt nicht zur Timeline");
    if (candidate.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) continue;
    // Eine bloße Erwähnung (auch im Kommentar) reicht nicht. Die eigene Zeile ist zugleich
    // für Stapel-PRs nutzbar, bei denen GitHub Closes nicht als Schließanweisung ausführt.
    if (!declaresIssue(candidate.body, n)) continue;
    prs.push(parsePr(candidate, repo));
  }
  return uniquePr(prs);
}

function declaresIssue(body: unknown, n: number): boolean {
  if (typeof body !== "string") return false;
  let fence: string | undefined;
  const claim = new RegExp(`^ {0,3}(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?\\s+#${n}\\s*$`, "i");
  for (const line of body.split(/\r?\n/)) {
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter.startsWith(fence) && /^ {0,3}(?:`{3,}|~{3,})\s*$/.test(line)) fence = undefined;
    } else if (!fence && claim.test(line)) return true;
  }
  return false;
}

export const STACK_CONTINUE = "factory-stack-resume";
export const predecessorLine = (n: number) => `Stapel-Vorgänger: #${n}`;
