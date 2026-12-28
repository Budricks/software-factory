import { factoryBranch, isSha, type StackPr } from "./stack.ts";
export type Gh = (args: string[]) => Promise<string>;

export async function stackRef(gh: Gh, repo: string, branch: string): Promise<string | undefined> {
  try {
    const sha = (await gh(["api", `repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "--jq", ".object.sha"])).trim();
    if (!isSha(sha)) throw Error("Ungültiger GitHub-Zweigstand");
    return sha;
  } catch (e) { if (/HTTP 404\b/.test(String(e))) return; throw e; }
}

export async function stackPr(gh: Gh, repo: string, n: number): Promise<StackPr | undefined> {
  const head = factoryBranch(n);
  const prs = JSON.parse(await gh(["api", `repos/${repo}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${repo.split("/")[0]}:${head}`)}`]));
  if (!Array.isArray(prs) || prs.length >= 100) throw Error("PR-Liste nicht eindeutig");
  // Geschlossene Alt-PRs haben keinen Vorrang vor einem offenen PR; zwei aktive Zuordnungen sind mehrdeutig.
  const relevant = prs.filter((p) => p.state === "open" || p.merged_at);
  const candidates = relevant.length ? relevant : prs;
  if (!candidates.length) return;
  if (candidates.length > 1 && (relevant.length || candidates.some((p) => p.state !== "closed"))) throw Error("Mehrere PRs für denselben Zweig");
  const p = candidates[0];
  if (!Number.isSafeInteger(p.number) || p.head?.ref !== head || !isSha(p.head?.sha) ||
      p.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() || p.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
      !p.base?.ref || !["closed", "open"].includes(p.state)) throw Error("PR gehört nicht eindeutig zu diesem Repo und Zweig");
  return { number: p.number, head, sha: p.head.sha, base: p.base.ref, state: p.merged_at ? "merged" : p.state,
    mergeSha: p.merged_at && isSha(p.merge_commit_sha) ? p.merge_commit_sha : undefined, body: p.body ?? "" };
}

export const STACK_CONTINUE = "factory-stack-resume";
export const predecessorLine = (n: number) => `Stapel-Vorgänger: #${n}`;
