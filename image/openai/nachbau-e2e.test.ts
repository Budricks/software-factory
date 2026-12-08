// Nachbau-Ende-zu-Ende (#11): Prüfung → Bau → Abnahme eines OpenAI-Auftrags, ohne Browser, ohne Docker, ohne Live-API.
//
// - Ziel: temporäres Git-Repo (bare) als Remote; gefälschtes `gh` (Zustand in Dateien, testkit.ts)
// - API: lokaler Responses-Nachbau (fake-api.ts) mit einem Skript pro Phase
// - Job: der echte image/entrypoint.sh im Testmodus, echte image/bin/factory-report und factory-verify
// - Runner: echte launch() (Mounts/Umgebung je Phase) und echte finish()/checkBuild() (gh über das gefälschte gh)
//
// Die docker-Argumente werden hier „ausgeführt“: -e wird zur Umgebung, -v …:/work zu FACTORY_WORK, -v …:/scenarios zum
// Szenario-Ersatzordner FACTORY_SCENARIOS (bei :ro schreibgeschützt). Fehlt der Mount (Bau), gibt es keinen Ersatzordner.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeApi, respond, functionCall, message, type ScriptStep, type FakeRequest } from "../openai-worker/fake-api.ts";
import { finish, launch, preflight, recordGuard, type Config } from "../../runner/main.ts";
import { bareRepo, fakeGh, git, IMAGE_BIN, REPO_ROOT, refOf, runEntrypoint, type FakeGh } from "./testkit.ts";

const isRoot = process.getuid?.() === 0;
const KEY = "sk-proj-SYNTHETISCH-e2e-" + Date.now();
const PR = "https://github.com/a/b/pull/1";
const SECRET_SCENARIO = "SZENARIO-GEHEIM-HALLO";

// Runner-Aufrufe von gh/docker: gh geht an dasselbe gefälschte gh wie im Job, docker ist ein No-op
let gh: FakeGh;
let dockerStart: { args: string[]; env: Record<string, string> };
(globalThis as any).Bun = {
  spawn(cmd: string[], opts: any) {
    const result = (async () => {
      const input = opts.stdin instanceof Blob ? await opts.stdin.text() : undefined;
      if (cmd[0] === "gh") {
        const r = spawnSync(join(gh.bin, "gh"), cmd.slice(1), { input, encoding: "utf8" });
        return { out: r.stdout, err: r.stderr, code: r.status ?? 1 };
      }
      if (cmd[0] === "docker" && cmd[1] === "run") dockerStart = { args: cmd.slice(1), env: opts.env };
      return { out: "", err: "", code: cmd[0] === "docker" ? 0 : 1 };
    })();
    const stream = (k: "out" | "err") => new ReadableStream({
      async start(c) { const r = await result; c.enqueue(new TextEncoder().encode(r[k])); c.close(); },
    });
    return { stdout: stream("out"), stderr: stream("err"), kill() {}, exited: result.then((r) => r.code) };
  },
};

type Phase = "check" | "build" | "accept";
/** Werkzeugausgaben in der Reihenfolge der Aufrufe (die letzte Anfrage enthält den ganzen Verlauf, store: false). */
const outputsOf = (q: FakeRequest): string[] =>
  (q.body?.input ?? []).filter((i: any) => i.type === "function_call_output").map((i: any) => String(i.output));

test("Nachbau-E2E: OpenAI-Auftrag durchläuft Prüfung → Bau → Abnahme mit frischen Laufartefakten",
  { skip: isRoot ? "als root greift der schreibgeschützte Szenario-Ersatz nicht (im Job-Image erzwingt docker :ro)" : false }, async () => {
  const d = mkdtempSync(join(tmpdir(), "sf-e2e-"));
  const home = join(d, "home"), dataDir = join(d, "data");
  mkdirSync(home);
  const bare = bareRepo(d, {
    "README.md": "# Ziel\n",
    ".factory/setup.json": JSON.stringify({ install: "true", checks: { "readme-da": "test -f README.md" } }),
  });
  gh = fakeGh(d, bare);
  const mainBefore = refOf(bare, "refs/heads/main");
  const keyFile = join(d, "openai.key");
  writeFileSync(keyFile, KEY + "\n");
  chmodSync(keyFile, 0o600);
  const cfg: Config = {
    repos: ["a/b"], label: "factory", maxParallel: 1, model: "opus", workflow: "pocock", pollSeconds: 60, jobTimeoutMinutes: 90,
    image: "img:test", dataDir, containerMemory: "3g", maxReworks: 2,
    openai: { models: ["gpt-test"], defaultModel: "gpt-test" }, openaiKeyFile: keyFile,
  } as Config;
  const jobDir = join(dataDir, "jobs", "a__b__7"), scenDir = join(dataDir, "scenarios", "a__b__7");
  for (const x of [jobDir, scenDir]) mkdirSync(x, { recursive: true });
  const issue = { number: 7, title: "Hallo-Datei", body: "## User Stories\n- US-1: hallo.txt existiert", url: "https://github.com/a/b/issues/7", labels: [], comments: [] };
  const requests: FakeRequest[] = [];
  const faultBin = join(d, "fault");
  mkdirSync(faultBin);
  const gitPath = execFileSync("bash", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(faultBin, "git"), `#!/usr/bin/env bash
if [ "$FAULT" = fetch ] && [ "$1" = fetch ]; then echo 'fatal: Could not resolve host: ROHE-FETCH-AUSGABE' >&2; exit 1; fi
if [ "$FAULT" = checkout ] && [ "$1" = checkout ]; then echo 'ROHE-CHECKOUT-AUSGABE' >&2; exit 42; fi
if [ "$1" = ls-remote ]; then
  if [ "$FAULT" = branch-dns ]; then echo 'fatal: Could not resolve host: ROHE-BRANCH-AUSGABE' >&2; exit 128; fi
  if [ "$FAULT" = branch-missing ]; then exit 2; fi
fi
exec "${gitPath}" "$@"
`, { mode: 0o755 });

  let startedAt: string;
  /** Ein Lauf wie launch() + Container + finish(): Mounts und Umgebung aus den echten docker-Argumenten. */
  async function phase(p: Phase, script: ScriptStep[], prUrl?: string, fault?: "fetch" | "checkout" | "branch-dns" | "branch-missing") {
    // Wie launch(): Vorabprüfung (Prüftor-Startwerte: Issue-Text wie von gh geliefert, Standardzweig) und festhalten
    const ghIssue = JSON.parse(spawnSync(join(gh.bin, "gh"), ["issue", "view", "7", "-R", "a/b", "--json", "body"], { encoding: "utf8" }).stdout);
    const pre = await preflight(cfg, "a/b", { ...issue, body: ghIssue.body } as any, { provider: "openai", model: "gpt-test" });
    assert.ok(!("error" in pre), JSON.stringify(pre));
    await launch(cfg, "a/b", issue as any, p, fault ? "retry" : "new", prUrl, undefined,
      { provider: "openai", model: "gpt-test" }, pre.guard);
    const { args, env: processEnv } = dockerStart;
    const env: Record<string, string> = {};
    let work = "", scen = "", ro = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-e") {
        const v = args[++i], eq = v.indexOf("=");
        if (eq > 0) env[v.slice(0, eq)] = v.slice(eq + 1);
        else env[v] = ({ ...processEnv, GH_TOKEN: "ghs_synthetisch" } as Record<string, string>)[v];
      } else if (args[i] === "-v") {
        const [host, target, mode] = args[++i].split(":");
        if (target === "/work") work = host;
        if (target === "/scenarios") { scen = host; ro = mode === "ro"; }
      }
    }
    const api = await startFakeApi(script);
    startedAt = new Date().toISOString();
    if (ro) { for (const f of ["scenarios.md"]) chmodSync(join(scen, f), 0o444); chmodSync(scen, 0o555); }
    let r;
    try {
      r = await runEntrypoint({
        ...env, FACTORY_WORK: work, ...(scen ? { FACTORY_SCENARIOS: scen } : {}),
        PATH: `${fault ? `${faultBin}:` : ""}${gh.bin}:${IMAGE_BIN}:${process.env.PATH}`, HOME: home,
        FAULT: fault ?? "",
        OPENAI_WORKER_TEST_MODE: "1", OPENAI_BASE_URL: api.baseUrl,
        FACTORY_PLAYBOOK: join(REPO_ROOT, "workflows", "pocock", "playbook.md"),
      });
    } finally {
      if (ro) { chmodSync(scen, 0o755); chmodSync(join(scen, "scenarios.md"), 0o644); }
      await api.close();
    }
    assert.equal(api.calls, script.length, `${p}: Skript vollständig abgearbeitet\n${r.out}`);
    requests.push(...api.requests);
    assert.equal(r.code, fault === "fetch" ? 1 : fault === "checkout" ? 42 : fault === "branch-dns" ? 128 : fault === "branch-missing" ? 2 : 0, `${p}: ${r.out}`);
    assert.doesNotMatch(r.out, /ROHE-(FETCH|CHECKOUT|BRANCH)-AUSGABE/);
    return { api, toolOutputs: api.requests.length ? outputsOf(api.requests[api.requests.length - 1]) : [] };
  }
  async function evaluate(p: Phase, exitCode = 0, mode = "new") {
    const label = (key: string) => dockerStart.args.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);
    await finish(cfg, { name: "sf-a-b-7", repo: "a/b", issue: 7, phase: p, mode, provider: "openai", model: "gpt-test", running: false,
      startedAt, finishedAt: new Date().toISOString(), exitCode, acceptance: { sha: label("sf.accept.sha"), url: label("sf.accept.pr") } } as any);
    const lines = readFileSync(join(dataDir, "metrics.jsonl"), "utf8").trim().split("\n");
    return JSON.parse(lines[lines.length - 1]);
  }

  // ---------- Prüfung: schreibt Szenarien in den (beschreibbaren) Ersatzordner, meldet approved ----------
  const check = await phase("check", [
    respond([functionCall("run_command", { command:
      `factory-report checking "Spec wird geprüft" && printf '# Szenarien\\n\\nS-1 (US-1): ${SECRET_SCENARIO}\\n' > "$FACTORY_SCENARIOS/scenarios.md" && factory-report approved "Baubar: hallo.txt anlegen."` }, "c1")]),
    respond([message("Prüfung fertig")]),
  ]);
  assert.ok(check.toolOutputs[0].includes("Gemeldet: approved"), check.toolOutputs[0]);
  assert.equal((await evaluate("check")).status, "approved");
  assert.ok(readFileSync(join(scenDir, "scenarios.md"), "utf8").includes(SECRET_SCENARIO));

  // ---------- Bau (Workflow pocock, ein Lauf mit Schrittfolge): committet, pusht, factory-verify, PR, built ----------
  const build = await phase("build", [
    respond([functionCall("run_command", { command:
      `echo "base=$FACTORY_DEFAULT_BRANCH szenarien=\${FACTORY_SCENARIOS:-keine}"; ls /scenarios 2>&1 | head -n 1; factory-report architecture "Spec und Tickets werden gelesen" && gh issue view $ISSUE -R "$REPO" --json subIssues --jq '.subIssues.nodes[]'` }, "b1")]),
    respond([functionCall("write_file", { path: "hallo.txt", content: "hallo\n" }, "b2")]),
    respond([functionCall("run_command", { command: [
      `factory-report implementing "hallo.txt"`, `git add -A`, `git commit -qm "feat(#7): hallo.txt"`, `git push -q -u origin factory/7`,
      `factory-report verifying "Pflicht-Checks und Pull Request"`, `factory-verify`,
      `printf 'Closes #7\\n\\nSpec: #7\\n' > "$HOME/pr.md"`,
      `gh pr create -R "$REPO" --base "$FACTORY_DEFAULT_BRANCH" --head factory/7 --title "feat(#7): Hallo" --body-file "$HOME/pr.md"`,
      `factory-report built "hallo.txt angelegt" --pr ${PR}`,
    ].join(" && ") }, "b3")]),
    respond([message("Bau fertig")]),
  ]);
  assert.ok(build.toolOutputs[0].includes("base=main szenarien=keine"), build.toolOutputs[0]);
  assert.ok(build.toolOutputs[2].includes("Gemeldet: built"), build.toolOutputs[2]);
  const pushed = refOf(bare, "refs/heads/factory/7");
  const verify = JSON.parse(readFileSync(join(jobDir, "verify.json"), "utf8"));
  assert.equal(verify.ok, true);
  assert.equal(verify.sha, pushed, "verify.json-SHA == gepushter Branch");
  const builtMetric = await evaluate("build");
  assert.equal(builtMetric.status, "accepting", JSON.stringify(builtMetric));
  const savedStatus = readFileSync(join(jobDir, "status.json"), "utf8"), savedVerify = readFileSync(join(jobDir, "verify.json"), "utf8");
  assert.equal(readFileSync(join(gh.state, "pr-base"), "utf8").trim(), "main");
  assert.equal(readFileSync(join(gh.state, "pr-head"), "utf8").trim(), "factory/7");

  // ---------- Vor-Worker-Abbruch im wiederverwendeten Job-Ordner (#30), kein API-Aufruf ----------
  const buildLog = readFileSync(join(jobDir, "openai.jsonl"), "utf8");
  assert.equal(JSON.parse(readFileSync(join(jobDir, "openai-result.json"), "utf8")).resultText, "Bau fertig");
  writeFileSync(join(jobDir, "openai.err"), "ALTE-BAU-DIAGNOSE\n");
  await phase("accept", [], PR, "fetch");
  const early = await evaluate("accept", 1, "retry");
  assert.equal(early.status, "failed");
  assert.equal(early.turns, null, "keine Bau-Metrik bei fehlendem Abnahmeergebnis");
  for (const f of ["status.json", "verify.json", "verify.md", "openai-result.json"]) {
    assert.ok(!existsSync(join(jobDir, f)), `${f} darf nicht aus dem Bau stammen`);
  }
  assert.equal(readFileSync(join(jobDir, "openai.jsonl"), "utf8"), buildLog);
  assert.match(gh.comments(), /kein Ergebnis gemeldet.*Exit-Code 1/);
  const diagnostic = /Vorbereitungsschritt: git-fetch \(Exit-Code 1\)\. UTC: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ; Fehlerklasse: dns\./;
  assert.match(gh.comments(), diagnostic);
  const runsDir = join(dataDir, "runs");
  const failedRun = join(runsDir, readdirSync(runsDir).find((f) => f.endsWith("__accept.json"))!);
  const archived = JSON.parse(readFileSync(failedRun, "utf8"));
  assert.equal(archived.phase, "accept");
  assert.equal(archived.mode, "retry");
  assert.equal(archived.runId, early.runId);
  assert.equal(archived.result, null);
  assert.match(archived.errTail, diagnostic);
  assert.doesNotMatch(archived.errTail, /ROHE-FETCH-AUSGABE/);
  assert.match(gh.comments(), /Vorbereitung des Repos fehlgeschlagen/);
  assert.doesNotMatch(gh.comments(), /Bau fertig|ALTE-BAU-DIAGNOSE|ROHE-FETCH-AUSGABE/);

  // Andere Stufe, nicht klassifizierbarer Fehler: der echte Exitcode bleibt erhalten.
  await phase("accept", [], PR, "checkout");
  assert.equal((await evaluate("accept", 42, "retry")).status, "failed");
  assert.match(gh.comments(), /Vorbereitungsschritt: git-checkout \(Exit-Code 42\)\. UTC: .*; Fehlerklasse: unclassified\./);
  assert.doesNotMatch(gh.comments(), /ROHE-CHECKOUT-AUSGABE/);

  for (const [fault, code, kind] of [["branch-dns", 128, "dns"], ["branch-missing", 2, "git-ref"]] as const) {
    await phase("accept", [], PR, fault);
    assert.equal((await evaluate("accept", code, "retry")).status, "failed");
    assert.match(gh.comments(), new RegExp(`Vorbereitungsschritt: git-ls-remote \\(Exit-Code ${code}\\)\\. UTC: .*; Fehlerklasse: ${kind}\\.`));
    assert.notEqual(git(join(jobDir, "repo"), "rev-parse", "HEAD"), mainBefore, "kein Checkout des Standard-Branch");
  }

  // ---------- Abnahme: sieht die Szenarien nur lesend, prüft den gepushten Stand, meldet accepted ----------
  const accept = await phase("accept", [
    respond([functionCall("run_command", { command:
      `cat "$FACTORY_SCENARIOS/scenarios.md"; if (echo x >> "$FACTORY_SCENARIOS/scenarios.md") 2>/dev/null; then echo SCHREIBBAR; else echo NUR-LESEND; fi; echo "sha=$(git rev-parse HEAD)"; factory-verify >/dev/null && echo VERIFY-GRUEN` }, "a1")]),
    respond([functionCall("run_command", { command:
      `printf 'Geprüfte SHA: %s\\nS-1 ✅\\n' "$(git rev-parse HEAD)" > "$HOME/abnahme.md" && factory-report accepted "Alle Szenarien bestanden." --pr ${PR} --body-file "$HOME/abnahme.md"` }, "a2")]),
    respond([message("Abnahme fertig")]),
  ], PR);
  for (const s of [SECRET_SCENARIO, "NUR-LESEND", `sha=${pushed}`, "VERIFY-GRUEN"]) assert.ok(accept.toolOutputs[0].includes(s), `${s}: ${accept.toolOutputs[0]}`);
  assert.ok(!accept.toolOutputs[0].includes("SCHREIBBAR"));
  assert.match(accept.toolOutputs[1], /Gemeldet: accepted/);
  assert.ok(!gh.labels().includes("factory:review"), "Status erst nach Runner-Auswertung");
  assert.doesNotMatch(gh.comments(), /Abnahme bestanden/);
  assert.equal((await evaluate("accept")).status, "review");
  assert.match(gh.comments(), new RegExp(`Geprüfter PR-Head: \`${pushed}\``));
  assert.deepEqual(JSON.parse(readFileSync(failedRun, "utf8")), archived, "spätere Läufe löschen die archivierte Diagnose nicht");
  assert.ok(gh.labels().includes("factory:review"), gh.labels().join(","));

  assert.equal(JSON.parse(readFileSync(join(jobDir, "verify.json"), "utf8")).sha, pushed);
  assert.equal(JSON.parse(readFileSync(join(jobDir, "status.json"), "utf8")).phase, "accept");
  assert.equal(JSON.parse(readFileSync(join(jobDir, "openai-result.json"), "utf8")).resultText, "Abnahme fertig");

  // Freitext bei Exit 0 ist kein Report, auch wenn der vorangehende Lauf accepted war.
  await phase("accept", [respond([message("Nur Freitext")])], PR);
  assert.equal((await evaluate("accept")).status, "failed");
  assert.ok(!existsSync(join(jobDir, "status.json")));
  assert.ok(!existsSync(join(jobDir, "verify.json")));
  assert.match(gh.comments(), /kein Ergebnis gemeldet\./);

  // Echte negative Abnahme: ein zusätzliches Akzeptanzkriterium schlägt fehl, kein Review-Erfolg.
  const negative = await phase("accept", [
    respond([functionCall("run_command", { command:
      `if test ! -f fehlt.txt; then printf 'S-2 fehlgeschlagen auf %s: fehlt.txt fehlt.\\n' "$(git rev-parse HEAD)" > "$HOME/befunde.md" && factory-report rework "S-2 fehlgeschlagen" --body-file "$HOME/befunde.md"; else exit 1; fi` }, "n1")]),
    respond([message("Abnahme nicht bestanden")]),
  ], PR);
  assert.match(negative.toolOutputs[0], /Gemeldet: rework/);
  assert.equal((await evaluate("accept")).status, "working");
  assert.match(gh.comments(), new RegExp(`S-2 fehlgeschlagen auf ${pushed}`));
  assert.ok(!gh.labels().includes("factory:review"));

  // ---------- Gegenprobe: nach factory-verify noch ein Commit gepusht → checkBuild lehnt ab ----------
  const other = join(d, "anderer-klon");
  execFileSync("git", ["clone", "-q", "-b", "factory/7", bare, other], { stdio: "pipe" });
  writeFileSync(join(other, "spaet.txt"), "nach factory-verify\n");
  git(other, "add", "-A");
  git(other, "commit", "-qm", "später Commit");
  git(other, "push", "-q", "origin", "factory/7");
  assert.notEqual(refOf(bare, "refs/heads/factory/7"), verify.sha);
  writeFileSync(join(jobDir, "status.json"), savedStatus);
  writeFileSync(join(jobDir, "verify.json"), savedVerify);
  const ghIssue = JSON.parse(spawnSync(join(gh.bin, "gh"), ["issue", "view", "7", "-R", "a/b", "--json", "body"], { encoding: "utf8" }).stdout);
  const pre = await preflight(cfg, "a/b", { ...issue, body: ghIssue.body } as any, { provider: "openai", model: "gpt-test" });
  recordGuard(cfg, "a/b", 7, "guard" in pre ? pre.guard : undefined);
  const rejected = await evaluate("build");
  assert.equal(rejected.status, "failed");
  assert.match(gh.comments(), /Die Checks liefen auf `[0-9a-f]{7}`, gepusht ist aber/);

  // ---------- Regeln über den ganzen Durchlauf ----------
  assert.equal(gh.violations(), "", "kein Merge, keine Spec-Änderung");
  assert.ok(!gh.calls().some((c) => /^pr merge|auto-merge|--auto\b/.test(c)), gh.calls().join("\n"));
  assert.equal(refOf(bare, "refs/heads/main"), mainBefore, "kein Push auf den Standard-Branch");
  const history = execFileSync("git", ["--git-dir", bare, "log", "--all", "-p"]).toString();
  assert.ok(!history.includes(SECRET_SCENARIO), "Szenarien nie im Repo");
  // Bau sah die Szenarien nie (weder in Anfragen noch in Werkzeugausgaben)
  for (const q of build.api.requests) assert.ok(!q.rawBody.includes(SECRET_SCENARIO));
  // Alle API-Anfragen gingen an den lokalen Nachbau (12 = Summe der Skripte), alle an POST /v1/responses, Schlüssel nur synthetisch
  assert.equal(requests.length, 12);
  for (const q of requests) {
    assert.equal(`${q.method} ${q.path}`, "POST /v1/responses");
    assert.equal(q.headers.authorization, `Bearer ${KEY}`);
    assert.match(String(q.headers.host), /^127\.0\.0\.1:\d+$/);
  }
});
