import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factoryBranch, isSha, type Move, type PreparedPush } from "./stack.ts";

type Git = (args: string[], cwd: string, timeoutMs?: number) => Promise<string>;
const FETCH_TIMEOUT_MS = 5 * 60_000; // Vollständige Historie für merge-base und merge-tree.

/** Kein Checkout fremder Dateien: Konfliktprüfung und Merge-Commit entstehen in einem temporären Bare-Repo. */
export async function prepareStackPush(remote: string, move: Move, run: Git): Promise<PreparedPush> {
  const cwd = mkdtempSync(join(tmpdir(), "factory-stack-"));
  const cleanup = () => rmSync(cwd, { recursive: true, force: true });
  const git = (...args: string[]) => run(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], cwd);
  const child = `refs/heads/${factoryBranch(move.child)}`;
  const target = `refs/heads/${move.to}`;
  try {
    if (![move.head, move.oldBase, move.targetSha, move.mergeSha].every(isSha) || child === target) throw Error("Ungültige Zweigstände");
    await git("check-ref-format", target);
    await git("init", "--bare", "--template=");
    await run(["-c", "core.hooksPath=/dev/null", "fetch", "--no-tags", "--", remote,
      `${child}:refs/factory/child`, `${target}:refs/factory/target`], cwd, FETCH_TIMEOUT_MS);
    if ((await git("rev-parse", "refs/factory/child")).trim() !== move.head ||
        (await git("rev-parse", "refs/factory/target")).trim() !== move.targetSha) throw Error("Zweigstand hat sich geändert");
    try {
      await git("merge-base", "--is-ancestor", move.oldBase, move.head);
      await git("merge-base", "--is-ancestor", move.mergeSha, move.targetSha);
    } catch { throw Error("Der Folge-Zweig enthält die alte Basis nicht oder der Zielzweig enthält den Vorgänger-Merge nicht"); }
    let sha = move.head;
    try { await git("merge-base", "--is-ancestor", move.targetSha, move.head); } catch {
      let tree: string;
      try { tree = (await git("merge-tree", "--write-tree", move.head, move.targetSha)).trim(); }
      catch { throw Error("Konflikt oder nicht ausführbare lokale Git-Vorprüfung beim Nachzug"); }
      if (!isSha(tree)) throw Error("Kein eindeutiger Merge-Baum");
      sha = (await git("-c", "user.name=Software Factory", "-c", "user.email=software-factory@users.noreply.github.com",
        "commit-tree", tree, "-p", move.head, "-p", move.targetSha, "-m", `Factory: Stapelbasis für #${move.child} nachziehen`)).trim();
      if (!isSha(sha)) throw Error("Kein eindeutiger Merge-Commit");
      await git("merge-base", "--is-ancestor", move.head, sha);
    }
    // Das normale Push-Protokoll schützt ab dem angebotenen Remote-Stand. Der Hook prüft zusätzlich,
    // dass genau der geplante Stand angeboten wurde (auch bei zwischenzeitlich zurückgesetztem Remote).
    writeFileSync(join(cwd, "pre-push"), `#!/bin/sh\nread local_ref local_sha remote_ref remote_sha || exit 1\n` +
      `[ "$local_sha" = '${sha}' ] && [ "$remote_ref" = '${child}' ] && [ "$remote_sha" = '${move.head}' ] && ! read extra\n`, { mode: 0o700 });
    return { sha, cleanup, push: async () => {
      await run(["-c", `core.hooksPath=${cwd}`, "-c", "push.followTags=false", "push", "--", remote, `${sha}:${child}`], cwd);
    } };
  } catch (e) { cleanup(); throw e; }
}
