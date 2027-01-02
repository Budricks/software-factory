import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// Der Testläufer isoliert jede Datei in einem eigenen Prozess. Vor dem ersten Test
// alle Gruppen und Rechte abgeben, damit auch die Attrappen unprivilegiert laufen.
if (process.getuid?.() === 0) {
  process.setgroups!([]);
  process.setgid!(65534);
  process.setuid!(65534);
  assert.notEqual(process.getuid(), 0);
}
for (const mode of ["hv-basisrot", "build", "failed", "wrong-head", "wrong-stage", "limit", "model", "restart", "accept", "moved", "dirty", "invalid-document"]) {
  test(`Job mit Attrappen: ${mode}`, t => {
    const dir = mkdtempSync(join(tmpdir(), "job-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const at = (...p: string[]) => join(dir, ...p);
    mkdirSync(at("bin"));
    mkdirSync(at("worker"));
    copyFileSync(join(import.meta.dirname, "extra.mjs"), at("worker/extra.mjs"));
    copyFileSync(join(import.meta.dirname, "hv-db-evidence.mjs"), at("worker/hv-db-evidence.mjs"));
    copyFileSync(join(import.meta.dirname, "../setup-config.mjs"), at("setup-config.mjs"));
    writeFileSync(at("playbook.md"), "Test");
    mkdirSync(at("workflows/test"), { recursive: true });
    writeFileSync(at("workflows/test/workflow.md"), "Ablauf");
    const id = randomUUID(), head = "7".repeat(40);
    const cmd = (name: string, script: string) => writeFileSync(at("bin", name), `#!/bin/sh
echo "${name} $*" >> "$FACTORY_WORK/calls"
${script}
`, { mode: 0o700 });
    const accept = ["accept", "dirty", "moved"].includes(mode);
    const pr = JSON.stringify([{ url: "pr", headRefOid: head, baseRefName: "main" }]);
    cmd("git", `case "$1" in
      rev-parse) echo ${head} ;;
      ls-tree) if [ "${mode}" = invalid-document ]; then printf '100644 blob ${head}\\tCLAUDE.md\\0'; fi ;;
      cat-file) if [ "$2" = -s ]; then echo 2; else printf 'A\\377'; fi ;;
      apply) cat > "$FACTORY_WORK/patch" ;;
      status) if [ "${mode}" = dirty ] && [ -f verified ]; then echo dirty; fi ;;
    esac`);
    cmd("gh", `case "$2" in
      list) if [ "${mode}" = moved ] && [ -f verified ]; then echo '${pr.replace(head, "8".repeat(40))}';
            elif [ "${accept}" = true ] || [ -f created ]; then echo '${pr}'; else echo '[]'; fi ;;
      create) cat > created && echo pr ;;
    esac`);
    cmd("factory-verify", mode === "failed" ? "exit 1" : 'test -z "$GH_TOKEN" && test "$1" = "$PWD" && touch verified');
    cmd("factory-report", "exit 0");
    if (mode === "hv-basisrot") {
      writeFileSync(at("prompt.md"), "## Issue: DB-Test\nBitte test:skonto-altplan prüfen.\n\n## Verlauf\n");
      cmd("factory-hv-db-test", `test -z "$GH_TOKEN" || exit 71
printf '%s\n' '{"sha":"${head}","tests":[{"name":"test:skonto-altplan","exit":1,"output":"assertion-failed"}]}'`);
    }
    const response = mode === "model" ? { errorKind: "model", errorStage: "exec", raw: "synthetisch" }
      : mode === "restart" ? { errorKind: "runner", errorStage: "reply", errorCode: "runner-restarted" }
      : mode === "limit" ? { errorKind: "limit", resetAt: 123 } : {
      headSha: mode === "wrong-head" ? "a".repeat(40) : head, patch: "test", summary: "ok", body: "ok",
      stage: accept || mode === "wrong-stage" ? "accepted" : "built",
    };
    if (mode === "hv-basisrot") {
      Object.assign(response, {stage: "question", question: "Fachliche Rückfrage"});
    }
    writeFileSync(at(`reply-${id}`), JSON.stringify(response));
    const r = spawnSync(process.execPath, [at("worker/extra.mjs")], { cwd: dir, encoding: "utf8", env: {
      PATH: at("bin") + ":" + process.env.PATH, WORKFLOW: "test", MODEL: "test-selected", FACTORY_TICKET: id, FACTORY_WORK: dir, FACTORY_BASE_SHA: head,
      FACTORY_DEADLINE: new Date(Date.now() + 10000).toISOString(), FACTORY_BASE_BRANCH: "main",
      ISSUE: "7", BRANCH: "factory/7", REPO: mode === "hv-basisrot" ? "Budricks/hausverwaltung" : "a/b", PHASE: accept ? "accept" : "build", GH_TOKEN: "synthetisch",
    } });
    const calls = readFileSync(at("calls"), "utf8");
    if (mode === "hv-basisrot") {
      assert.match(calls, /factory-hv-db-test --auftrag/);
      assert.deepEqual(JSON.parse(readFileSync(at("hv-db-basis.json"), "utf8")).tests,
        [{name: "test:skonto-altplan", exit: 1, output: "assertion-failed"}]);
    }
    assert.equal(r.status, ["hv-basisrot", "build", "accept"].includes(mode) ? 0 : 1, calls);
    assert.doesNotMatch(r.stdout + r.stderr + calls, /synthetisch/);
    if (mode === "build") {
      assert.match(calls, /git apply[\s\S]+git commit[\s\S]+factory-verify[\s\S]+git push origin \w+:refs\/heads\/factory\/7[\s\S]+gh pr create[\s\S]+factory-report built/);
      assert.equal(readFileSync(at("patch"), "utf8"), "test");
      assert.equal(readFileSync(at("created"), "utf8"), "ok");
    } else assert.doesNotMatch(calls, /git push|gh pr create/);
    if (mode === "accept") assert.match(calls, /factory-verify[\s\S]+factory-report accepted/);
    if (mode === "invalid-document") assert.match(r.stderr, /worker request invalid-document/);
    if (mode === "dirty" || mode === "moved") assert.doesNotMatch(calls, /factory-report/);
    if (mode === "limit" || mode === "restart") assert.deepEqual(JSON.parse(readFileSync(at("openai-result.json"), "utf8")), { isError: true, ...response });
    if (mode === "wrong-stage") {
      assert.equal(JSON.parse(readFileSync(at("openai-result.json"), "utf8")).errorCode, "invalid-stage");
      assert.match(r.stderr, /worker reply invalid-stage/);
    }
    if (mode === "model" || mode === "failed") assert.deepEqual(JSON.parse(readFileSync(at("openai-result.json"), "utf8")),
      mode === "model" ? { isError: true, errorKind: "model", errorStage: "exec" }
        : { isError: true, errorKind: "worker", errorStage: "verify", errorCode: "command-failed" });
  });
}

test("#222 Nachweis ist an den Kopf gebunden und enthält nur feste Ausgabeklassen", async () => {
  const { hvDbEvidence } = await import("./hv-db-evidence.mjs");
  const head = "a".repeat(40), sample = "synthetische-private-Ausgabe";
  const row = {name: "test:probe", exit: 1, output: "assertion-failed"};
  assert.deepEqual(hvDbEvidence({sha: head, detail: sample, tests: [{...row, stderr: sample}]}, head),
    {sha: head, tests: [row]});
  for (const evidence of [
    {sha: "b".repeat(40), tests: [row]}, {sha: head, modified: true, tests: [row]},
    {sha: head, tests: [{...row, exit: null}]}, {sha: head, tests: [{...row, output: sample}]},
  ]) assert.throws(() => hvDbEvidence(evidence, head), /invalid-test-evidence/);
});

test("#222 ein ausdrücklich als T1 ausgeführter Test benötigt keine Job-Datenbank", t => {
  const dir = mkdtempSync(join(tmpdir(), "hv-t1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, {cwd: dir, encoding: "utf8"});
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    scripts: {"test:fachfall-t1": "tsx scripts/test-t2-fachfall.ts --t1"}
  }));
  writeFileSync(join(dir, "prompt.md"), "## Issue: T1\nBitte test:fachfall-t1 prüfen.\n## Verlauf\n");
  git("init", "--quiet");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/factory-hv-db-test"), "--auftrag"], {
    cwd: dir, encoding: "utf8", env: {PATH: process.env.PATH, REPO: "Budricks/hausverwaltung",
      FACTORY_WORK: dir, FACTORY_DEADLINE: new Date(Date.now() + 10000).toISOString()}
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {sha: git("rev-parse", "HEAD"), tests: []});
});

test("#222 HV-Verify akzeptiert im Netz keinen bloßen Offline-Schalter", t => {
  if (process.platform !== "linux") return t.skip("Linux-Netzschnittstellen erforderlich");
  const dir = mkdtempSync(join(tmpdir(), "hv-verify-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const r = spawnSync("bash", [join(import.meta.dirname, "../bin/factory-verify"), dir], {
    env: {PATH: process.env.PATH, REPO: "Budricks/hausverwaltung", FACTORY_WORK: dir, FACTORY_HV_OFFLINE: "1"},
    encoding: "utf8",
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /HV-Netztrennung fehlt|kein Git-Checkout/);
});
