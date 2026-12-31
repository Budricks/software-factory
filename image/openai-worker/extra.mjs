// Nur der Job veröffentlicht. Aus der Antwort kommen weder Befehle noch Ziele.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mergeSetup } from "../setup-config.mjs";

const { REPO, ISSUE, BRANCH, PHASE, MODEL, WORKFLOW, FACTORY_WORK: work, FACTORY_TICKET: id,
  FACTORY_BASE_SHA: base, FACTORY_BASE_BRANCH: target, FACTORY_STACK_PREDECESSOR: previous } = process.env;
const deadline = Date.parse(process.env.FACTORY_DEADLINE);
const call = (name, args, input, env = process.env) => execFileSync(name, args,
  { input, encoding: "utf8", stdio: "pipe", env, timeout: Math.max(1, deadline - Date.now()) }).trim();
const git = (...args) => call("git", args);
const result = data => writeFileSync(join(work, "openai-result.json"), JSON.stringify(data), { flag: "wx" });
const requireOk = ok => { if (!ok) throw Error(); };
const checks = () => {
  const { GH_TOKEN, GITHUB_TOKEN, ...env } = process.env;
  const setup = mergeSetup(process.cwd(), { verify: true });
  const install = setup && JSON.parse(setup.replace(/^ALT\n\uFEFF?/, "")).install;
  if (install) call("bash", ["-lc", install], undefined, env);
  call("factory-verify", [process.cwd()], undefined, env);
};

let stage = "start";
async function run() {
  requireOk(MODEL && process.getuid() !== 0 && /^[a-f0-9-]{36}$/.test(id) && Date.now() < deadline);
  requireOk(/^[1-9]\d*$/.test(ISSUE) && BRANCH === `factory/${ISSUE}` && target && target !== BRANCH);
  stage = "checkout";
  const head = git("rev-parse", "HEAD");
  requireOk(!git("status", "--porcelain"));
  stage = "request";
  const request = join(work, `request-${id}`), reply = join(work, `reply-${id}`);
  const book = new URL(`../workflows/${WORKFLOW}/playbook.md`, import.meta.url);
  const rules = readFileSync(existsSync(book) ? book : new URL("../playbook.md", import.meta.url), "utf8");
  writeFileSync(request + ".tmp", JSON.stringify({ head, base, rules }), { flag: "wx" });
  renameSync(request + ".tmp", request);
  stage = "reply";
  while (!existsSync(reply)) {
    requireOk(Date.now() < deadline);
    await delay(500);
  }
  const r = JSON.parse(readFileSync(reply, "utf8"));
  unlinkSync(reply);
  unlinkSync(request);
  if (r.errorKind) {
    result({ isError: true, errorKind: r.errorKind, errorStage: r.errorStage, resetAt: r.resetAt });
    process.exitCode = 1;
    return;
  }
  const last = process.env.FACTORY_LAST === "1";
  const allowed = { check: ["approved", "rejected"], build: ["built"], accept: ["accepted", last ? "unresolved" : "rework"] };
  requireOk(r.headSha === head && head === git("rev-parse", "HEAD") && !git("status", "--porcelain"));
  requireOk(allowed[PHASE]?.includes(r.stage) || r.stage === "question");
  requireOk(r.summary && r.summary.length < 8000 && Date.now() < deadline);
  const args = [r.stage, r.summary];
  if (r.stage === "question" || r.stage === "rejected") {
    requireOk(r.question && r.question.length < 32000);
    args.push("--question", r.question);
  } else if (PHASE === "check") {
    requireOk(r.scenarios && Buffer.byteLength(r.scenarios) <= 200_000);
    const file = "/scenarios/scenarios.md";
    writeFileSync(file + "." + id, r.scenarios, { flag: "wx" });
    renameSync(file + "." + id, file);
  } else {
    const draft = process.env.FACTORY_DRAFT === "1";
    const currentPr = expected => {
      const list = JSON.parse(call("gh", ["pr", "list", "-R", REPO, "--head", BRANCH, "--state", "open",
        "--json", "url,baseRefName,headRefOid,isCrossRepository,isDraft"]));
      const pr = list[0];
      requireOk(Array.isArray(list) && (!list.length || (list.length === 1 && !pr.isCrossRepository &&
        pr.headRefOid === expected && pr.baseRefName === target && (!draft || pr.isDraft))));
      return pr?.url;
    };
    stage = "publish";
    let url = currentPr(head);
    let expected = head;
    if (PHASE === "build") {
      stage = "apply";
      requireOk(r.patch);
      call("git", ["apply", "--index", "--binary", "-"], r.patch);
      requireOk(!git("diff", "--cached", "--name-only", "--", "features/*/spec.md"));
      git("commit", "-m", `Factory #${ISSUE}`);
      expected = git("rev-parse", "HEAD");
      stage = "verify";
      checks();
      requireOk(expected === git("rev-parse", "HEAD") && !git("status", "--porcelain"));
      stage = "publish";
      git("push", "origin", `${expected}:refs/heads/${BRANCH}`);
      const body = r.body + (previous ? `\n\nStapel-Vorgänger: #${previous}` : "");
      if (url && r.body) call("gh", ["pr", "edit", url, "-R", REPO, "--body-file", "-"], body);
      if (!url) url = call("gh", ["pr", "create", "-R", REPO, "--head", BRANCH, "--base", target,
        "--title", `Factory #${ISSUE}`, "--body-file", "-", ...(draft ? ["--draft"] : [])], body || r.summary);
    } else {
      requireOk(url && r.body);
      if (r.stage === "accepted") {
        stage = "verify";
        checks();
        stage = "publish";
      }
      const file = join(work, `report-${id}`);
      writeFileSync(file, r.body, { flag: "wx" });
      args.push("--body-file", file);
    }
    requireOk(url && currentPr(expected) === url && git("rev-parse", "HEAD") === expected && !git("status", "--porcelain"));
    args.push("--pr", url);
  }
  stage = "report";
  call("factory-report", args);
  result({ isError: false, reportedModel: MODEL, usage: r.usage && { ...r.usage, cacheReadTokens: r.usage.cachedInputTokens } });
}

run().catch(() => {
  process.exitCode = 1;
  try { result({ isError: true, errorKind: Date.now() >= deadline ? "timeout" : "worker", errorStage: stage }); }
  catch { /* Kein Rohtext, auch wenn die Ergebnisdatei nicht geschrieben werden kann. */ }
});
