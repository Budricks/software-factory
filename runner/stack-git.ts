import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factoryBranch, isSha, type Move, type PreparedPush } from "./stack.ts";

export class MergeConflict extends Error {}
export class TargetChanged extends Error {}

type Git = (args: string[], cwd: string, timeoutMs?: number) => Promise<string>;
const FETCH_TIMEOUT_MS = 5 * 60_000; // Vollständige Historie für merge-base und merge-tree.

/** Kein Checkout fremder Dateien: Konfliktprüfung und Merge-Commit entstehen in einem temporären Bare-Repo. */
export async function prepareStackPush(remote: string, move: Move, run: Git): Promise<PreparedPush> {
  return prepareBranchPush(remote, move, run);
}

type BranchUpdate = { child: number; to: string; head?: string; oldBase?: string; targetSha: string; mergeSha: string; source?: { branch: string; sha: string } };
/** Auch für einen reinen Prüflauf ohne gepushten Kartenzweig: dann nur den Zielstand prüfen, keinen Zweig anlegen. */
export async function prepareBranchPush(remote: string, move: BranchUpdate, run: Git, root = tmpdir()) {
  const cwd = mkdtempSync(join(root, "factory-merge-"));
  const cleanup = () => rmSync(cwd, { recursive: true, force: true });
  const git = (...args: string[]) => run(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], cwd);
  const child = `refs/heads/${factoryBranch(move.child)}`;
  const target = `refs/heads/${move.to}`;
  try {
    if (![move.targetSha, move.mergeSha].every(isSha) || (move.head !== undefined && !isSha(move.head)) || (move.oldBase !== undefined && !isSha(move.oldBase)) || child === target) throw Error("Ungültige Zweigstände");
    const source = move.source ? `refs/heads/${move.source.branch}` : child;
    const sourceSha = move.source?.sha ?? move.head;
    if (sourceSha && !isSha(sourceSha)) throw Error("Ungültiger Ausgangsstand");
    await git("check-ref-format", source);
    await git("check-ref-format", target);
    await git("init", "--bare", "--template=");
    await run(["-c", "core.hooksPath=/dev/null", "fetch", "--no-tags", "--", remote,
      ...(sourceSha ? [`${source}:refs/factory/child`] : []), `${target}:refs/factory/target`], cwd, FETCH_TIMEOUT_MS);
    if (sourceSha && (await git("rev-parse", "refs/factory/child")).trim() !== sourceSha) throw Error("Kartenkopf hat sich geändert");
    if ((await git("rev-parse", "refs/factory/target")).trim() !== move.targetSha) throw new TargetChanged("Zweigstand hat sich geändert");
    try {
      if (move.oldBase && move.head) await git("merge-base", "--is-ancestor", move.oldBase, move.head);
      await git("merge-base", "--is-ancestor", move.mergeSha, move.targetSha);
    } catch { throw Error("Der Folge-Zweig enthält die alte Basis nicht oder der Zielzweig enthält den Vorgänger-Merge nicht"); }
    let sha = sourceSha ?? move.targetSha;
    try { await git("merge-base", "--is-ancestor", move.targetSha, sha); } catch {
      if (!sourceSha) throw Error("Fehlender Ausgangsstand");
      let tree: string;
      try { tree = (await git("merge-tree", "--write-tree", sourceSha, move.targetSha)).trim(); }
      catch (e) {
        if ((e as { exitCode?: number }).exitCode === 1) throw new MergeConflict("Konflikt beim Nachzug");
        throw Error("Konflikt oder nicht ausführbare lokale Git-Vorprüfung beim Nachzug");
      }
      if (!isSha(tree)) throw Error("Kein eindeutiger Merge-Baum");
      sha = (await git("-c", "user.name=Software Factory", "-c", "user.email=software-factory@users.noreply.github.com",
        "commit-tree", tree, "-p", sourceSha, "-p", move.targetSha, "-m", `Factory: Basis für #${move.child} nachziehen`)).trim();
      if (!isSha(sha)) throw Error("Kein eindeutiger Merge-Commit");
      await git("merge-base", "--is-ancestor", sourceSha, sha);
    }
    // Das normale Push-Protokoll schützt ab dem angebotenen Remote-Stand. Der Hook prüft zusätzlich,
    // dass genau der geplante Stand angeboten wurde (auch bei zwischenzeitlich zurückgesetztem Remote).
    writeFileSync(join(cwd, "pre-push"), `#!/bin/sh\nread local_ref local_sha remote_ref remote_sha || exit 1\n` +
      `[ "$local_sha" = '${sha}' ] && [ "$remote_ref" = '${child}' ] && [ "$remote_sha" = '${move.head}' ] && ! read extra\n`, { mode: 0o700 });
    return { sha, cleanup,
      patch: (base: string) => git("diff", "--no-ext-diff", "--no-textconv", "--binary", "--no-renames", base, sha, "--"),
      bundle: async (base: string) => {
        await git("update-ref", "refs/heads/verified-base", base);
        await git("update-ref", "refs/heads/candidate", sha);
        const path = join(cwd, "candidate.bundle");
        await git("bundle", "create", path, "refs/heads/candidate", "refs/heads/verified-base");
        chmodSync(path, 0o444);
        return path;
      },
      push: async () => {
        if (!move.head || sha === move.head) return;
        await run(["-c", `core.hooksPath=${cwd}`, "-c", "push.followTags=false", "push", "--", remote, `${sha}:${child}`], cwd);
      },
    };
  } catch (e) { cleanup(); throw e; }
}
