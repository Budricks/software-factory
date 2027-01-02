// Nur der Job veröffentlicht. Aus der Antwort kommen weder Befehle noch Ziele.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hvDbEvidence as verifyHvEvidence } from "./hv-db-evidence.mjs";
import { mergeSetup } from "../setup-config.mjs";

const { REPO, ISSUE, BRANCH, PHASE, MODEL, WORKFLOW, FACTORY_WORK: work, FACTORY_TICKET: id,
  FACTORY_BASE_SHA: base, FACTORY_BASE_BRANCH: target, FACTORY_STACK_PREDECESSOR: previous } = process.env;
const deadline = Date.parse(process.env.FACTORY_DEADLINE);
const call = (name, args, input, env = process.env) => execFileSync(name, args,
  { input, encoding: "utf8", stdio: "pipe", env, timeout: Math.max(1, deadline - Date.now()) }).trim();
const git = (...args) => call("git", args);
const result = data => writeFileSync(join(work, "openai-result.json"), JSON.stringify(data), { flag: "wx" });
const requireOk = (ok, code = "invalid-state") => { if (!ok) throw new JobError(code); };
class JobError extends Error {}
const checks = () => {
  const { GH_TOKEN, GITHUB_TOKEN, ...env } = process.env;
  const setup = mergeSetup(process.cwd(), { verify: true });
  const install = setup && JSON.parse(setup.replace(/^ALT\n\uFEFF?/, "")).install;
  if (REPO.toLowerCase() !== "budricks/hausverwaltung" && install) call("bash", ["-lc", install], undefined, env);
  call("factory-verify", [process.cwd()], undefined, env);
};

// Ausschließlich versionierte Dokumente des geprüften Kopfs, keine Links oder lokalen Dateien.
function projectDocs(head) {
  const paths = ["CLAUDE.md", "docs/briefing.md", "docs/PRD.md", "docs/stack.md", "docs/design-system.md"];
  const entries = git("ls-tree", "-rz", "--full-tree", head, "--", ...paths, "docs/agents").split("\0");
  const docs = [];
  let bytes = 0;
  for (const entry of entries) {
    if (!entry) continue;
    const split = entry.indexOf("\t");
    requireOk(split > 0, "invalid-document");
    const meta = entry.slice(0, split), path = entry.slice(split + 1);
    if (!paths.includes(path) && !/^docs\/agents\/[\w.-]+\.md$/.test(path)) continue;
    const [mode, type, sha] = meta.split(" ");
    requireOk(/^100(644|755)$/.test(mode) && type === "blob", "invalid-document");
    bytes += Number(git("cat-file", "-s", sha));
    requireOk(bytes <= 250_000 && docs.length < 64, "context-size");
    const raw = execFileSync("git", ["cat-file", "blob", sha], { stdio: "pipe", timeout: Math.max(1, deadline - Date.now()) });
    let body;
    try { body = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
    catch { throw new JobError("invalid-document"); }
    requireOk(body.trim() && !body.includes("\0"), "invalid-document");
    docs.push({ path, body });
  }
  return docs;
}

let stage = "start";
async function run() {
  requireOk(MODEL && process.getuid() !== 0 && /^[a-f0-9-]{36}$/.test(id) && Date.now() < deadline);
  requireOk(/^[1-9]\d*$/.test(ISSUE) && BRANCH === `factory/${ISSUE}` && target && target !== BRANCH);
  stage = "checkout";
  const head = git("rev-parse", "HEAD");
  requireOk(!git("status", "--porcelain"));
  stage = "request";
  const request = join(work, `request-${id}`), reply = join(work, `reply-${id}`);
  requireOk(/^[a-z0-9][a-z0-9_-]*$/i.test(WORKFLOW ?? ""), "invalid-workflow");
  const book = new URL(`../workflows/${WORKFLOW}/playbook.md`, import.meta.url);
  const rules = readFileSync(existsSync(book) ? book : new URL("../playbook.md", import.meta.url), "utf8");
  const workflow = readFileSync(new URL("workflow.md", book), "utf8");
  let hvDbEvidence;
  if (REPO.toLowerCase() === "budricks/hausverwaltung") {
    stage = "hv-db-test";
    const evidenceFile = join(work, "hv-db-basis.json");
    if (existsSync(evidenceFile)) unlinkSync(evidenceFile);
    const env = {PATH: process.env.PATH, REPO, FACTORY_WORK: work, FACTORY_DEADLINE: process.env.FACTORY_DEADLINE};
    hvDbEvidence = verifyHvEvidence(JSON.parse(call("factory-hv-db-test", ["--auftrag"], undefined, env)), head);
    for (const row of hvDbEvidence.tests) console.log(`[factory] HV-T2 ${head} ${row.name} ${row.output} (Exit ${row.exit})`);
    writeFileSync(evidenceFile, JSON.stringify(hvDbEvidence), {flag: "wx", mode: 0o600});
    requireOk(!git("status", "--porcelain"), "checkout-changed");
    stage = "request";
  }
  const payload = JSON.stringify({ head, base, rules, workflow, docs: projectDocs(head), hvDbEvidence });
  requireOk(Buffer.byteLength(payload) <= 500_000, "context-size");
  writeFileSync(request + ".tmp", payload, { flag: "wx" });
  renameSync(request + ".tmp", request);
  stage = "reply";
  while (!existsSync(reply)) {
    requireOk(Date.now() < deadline);
    await delay(500);
  }
  let r;
  try { r = JSON.parse(readFileSync(reply, "utf8")); }
  catch { throw new JobError("invalid-json"); }
  unlinkSync(reply);
  unlinkSync(request);
  if (r.errorKind) {
    result({ isError: true, errorKind: r.errorKind, errorStage: r.errorStage, errorCode: r.errorCode, resetAt: r.resetAt });
    process.exitCode = 1;
    return;
  }
  const last = process.env.FACTORY_LAST === "1";
  const allowed = { check: ["approved", "rejected"], build: ["built"], accept: ["accepted", last ? "unresolved" : "rework"] };
  requireOk(r.headSha === head && head === git("rev-parse", "HEAD") && !git("status", "--porcelain"), "head-changed");
  requireOk(allowed[PHASE]?.includes(r.stage) || r.stage === "question", "invalid-stage");
  requireOk(r.summary && r.summary.length < 8000 && Date.now() < deadline, "invalid-summary");
  const args = [r.stage, r.summary];
  if (r.stage === "question" || r.stage === "rejected") {
    requireOk(r.question && r.question.length < 32000, "invalid-question");
    args.push("--question", r.question);
  } else if (PHASE === "check") {
    requireOk(r.scenarios && Buffer.byteLength(r.scenarios) <= 200_000, "invalid-scenarios");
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
      requireOk(r.patch, "empty-patch");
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
      requireOk(url && r.body, "missing-report");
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

run().catch(error => {
  process.exitCode = 1;
  const errorKind = Date.now() >= deadline ? "timeout" : "worker";
  const errorCode = error instanceof JobError ? error.message : error?.status != null ? "command-failed" : "io";
  console.error(`[factory] ${errorKind} ${stage} ${errorCode}`);
  try { result({ isError: true, errorKind, errorStage: stage, errorCode }); }
  catch { /* Kein Rohtext, auch wenn die Ergebnisdatei nicht geschrieben werden kann. */ }
});
