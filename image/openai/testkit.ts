// Test-Helfer für die Phasen-Tests und den Nachbau-Ende-zu-Ende-Test (#11). Keine Netzwerkaufrufe, kein Docker:
// - bareRepo: temporäres Git-Repo als „GitHub-Remote“ (bare), Standard-Branch main
// - fakeGh: gefälschtes `gh` im PATH, Zustand in Dateien (Aufrufe, Labels, Kommentare, PRs, Verstöße)
// - runEntrypoint: startet den echten image/entrypoint.sh

import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ENTRYPOINT = join(import.meta.dirname, "..", "entrypoint.sh");
export const IMAGE_BIN = join(import.meta.dirname, "..", "bin");
export const REPO_ROOT = join(import.meta.dirname, "..", "..");

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=T", ...args], { cwd, stdio: "pipe" }).toString().trim();
}

/** Bare-Repo mit einem ersten Commit auf main, der `files` enthält. */
export function bareRepo(dir: string, files: Record<string, string> = {}): string {
  const src = join(dir, "src");
  mkdirSync(src);
  git(src, "init", "-q", "-b", "main");
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(src, f, ".."), { recursive: true });
    writeFileSync(join(src, f), c);
  }
  git(src, "add", "-A");
  git(src, "commit", "-q", "--allow-empty", "-m", "init");
  const bare = join(dir, "bare.git");
  execFileSync("git", ["clone", "-q", "--bare", src, bare], { stdio: "pipe" });
  return bare;
}

export const refOf = (bare: string, ref: string) => {
  try { return execFileSync("git", ["--git-dir", bare, "rev-parse", "--verify", "-q", ref], { stdio: "pipe" }).toString().trim(); } catch { return ""; }
};

export type FakeGh = { bin: string; state: string; calls(): string[]; violations(): string; comments(): string; labels(): string[] };

/** Gefälschtes gh für Repo a/b, Issue 7. Alles, was nicht erlaubt ist (Merge, Spec-Änderung), landet in `verstoesse`. */
export function fakeGh(dir: string, bare: string): FakeGh {
  const bin = join(dir, "bin"), state = join(dir, "gh-state");
  mkdirSync(bin, { recursive: true });
  mkdirSync(state, { recursive: true });
  const issue = JSON.stringify({ number: 7, title: "Hallo-Datei", body: "## Problem Statement\nEs fehlt hallo.txt.\n\n## User Stories\n- US-1: hallo.txt existiert",
    url: "https://github.com/a/b/issues/7", labels: [], comments: [], subIssues: { totalCount: 0, nodes: [] } });
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
S='${state}'; BARE='${bare}'
printf '%s\\n' "$*" >> "$S/calls.log"
case "$1" in
  auth) [ "$2" = token ] && echo ghs_synthetisch; exit 0 ;;
  api)
    case "$2" in
      user) case "$*" in *login*) echo bot ;; *) echo 1 ;; esac ;;
      repos/*/git/ref/heads/*) git --git-dir "$BARE" rev-parse --verify -q "refs/heads/\${2#*/git/ref/heads/}" || exit 1 ;;
      repos/a/b) case "$*" in *default_branch*) echo main ;; *) exit 1 ;; esac ;;
      *) exit 1 ;;
    esac ;;
  repo)
    case "$2" in
      clone) git clone -q "$BARE" "$4" ;;
      view) echo main ;;
      *) exit 1 ;;
    esac ;;
  issue)
    case "$2" in
      view)
        case "$*" in
          *"--json labels"*) cat "$S/labels" 2>/dev/null; exit 0 ;;
          *totalCount*) echo 0 ;;
          *subIssues*--jq*) : ;;
          *) printf '%s\\n' '${issue}' ;;
        esac ;;
      edit)
        case "$*" in *--body*) echo "gh $*" >> "$S/verstoesse" ;; esac
        shift 2
        while [ $# -gt 0 ]; do
          case "$1" in
            --add-label) echo "$2" >> "$S/labels"; shift 2 ;;
            --remove-label) grep -vxF "$2" "$S/labels" > "$S/labels.neu" 2>/dev/null; mv "$S/labels.neu" "$S/labels"; shift 2 ;;
            *) shift ;;
          esac
        done ;;
      comment) cat >> "$S/comments"; echo >> "$S/comments" ;;
      *) exit 1 ;;
    esac ;;
  pr)
    case "$2" in
      create)
        while [ $# -gt 0 ]; do case "$1" in --head) echo "$2" > "$S/pr-head"; shift 2 ;; --base) echo "$2" > "$S/pr-base"; shift 2 ;; *) shift ;; esac; done
        echo https://github.com/a/b/pull/1 | tee "$S/pr" ;;
      list)
        if [ ! -f "$S/pr" ]; then echo '[]'; exit 0; fi
        HEAD_REF=$(cat "$S/pr-head")
        SHA=$(git --git-dir "$BARE" rev-parse --verify -q "refs/heads/$HEAD_REF")
        jq -nc --arg url "$(cat "$S/pr")" --arg ref "$HEAD_REF" --arg sha "$SHA" \
          '[{number:1, url:$url, state:"OPEN", headRefName:$ref, headRefOid:$sha, isCrossRepository:false}]' ;;
      diff) git --git-dir "$BARE" diff --name-only "refs/heads/$(cat "$S/pr-base")...refs/heads/$(cat "$S/pr-head")" ;;
      comment) cat >> "$S/pr-comments" ;;
      edit|ready|view) exit 0 ;;
      merge) echo "gh $*" >> "$S/verstoesse"; exit 1 ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  const read = (f: string) => { try { return readFileSync(join(state, f), "utf8"); } catch { return ""; } };
  return {
    bin, state,
    calls: () => read("calls.log").split("\n").filter(Boolean),
    violations: () => read("verstoesse"),
    comments: () => read("comments"),
    labels: () => read("labels").split("\n").filter(Boolean),
  };
}

export function runEntrypoint(env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn("bash", [ENTRYPOINT], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => out += c);
    p.stderr.on("data", (c) => out += c);
    p.on("close", (code) => resolve({ code, out }));
  });
}
