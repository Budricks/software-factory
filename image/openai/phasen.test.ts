// OpenAI-Anweisungen je Phase/Bau-Schritt (#11): Der echte Entrypoint stellt für den OpenAI-Arbeiter Auftrag und Instruktionen
// zusammen (prompt.md + Phasenanweisung, Playbook + OpenAI-Zusatz). Der Claude-Weg hat einen eigenen Regressionstest.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeApi, respond, functionCall, message } from "../openai-worker/fake-api.ts";
import { bareRepo, fakeGh, git, IMAGE_BIN, REPO_ROOT, runEntrypoint } from "./testkit.ts";

const DIR = import.meta.dirname;
const isRoot = process.getuid?.() === 0;
const PHASE_FILES = ["check.md", "build.md", "build-pocock.md", "accept.md"];

test("Phasenanweisungen setzen keine Claude-Slash-Commands, Skills oder Sub-Agents voraus", () => {
  for (const f of PHASE_FILES) {
    const t = readFileSync(join(DIR, f), "utf8");
    assert.doesNotMatch(t, /(^|[\s`(])\/(to-tickets|implement-spec|implement|tdd|code-review|to-spec|grill-with-docs|write-spec)\b/m, f);
    assert.doesNotMatch(t, /Skill `[a-z-]+` (aufrufen|verwenden)|Sub-Agent (starten|nutzen)|AskUserQuestion/i, f);
    // ausführbar mit den Arbeiter-Werkzeugen: Meldungen laufen über run_command + factory-report
    assert.match(t, /factory-report/, f);
  }
  const zusatz = readFileSync(join(DIR, "zusatz.md"), "utf8");
  assert.match(zusatz, /Slash-Commands .* gibt es hier nicht/);
  for (const tool of ["list_files", "read_file", "write_file", "edit_file", "run_command"]) assert.ok(zusatz.includes(tool), tool);
  // Bau im Workflow pocock: ausdrückliche Schrittfolge in einem Lauf
  const pocock = readFileSync(join(DIR, "build-pocock.md"), "utf8");
  const order = ["gh issue view", "git commit", "git push", "factory-verify", "gh pr create", "factory-report built"].map((s) => pocock.indexOf(s));
  assert.ok(order.every((i) => i >= 0), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

// Entwurfs-Vorgabe (#117): Verlangt das Issue einen Entwurfs-PR und ist der PR keiner, ist das ein blockierender Befund.
test("Abnahme-Anweisungen: nicht-Entwurf bei verlangtem Entwurfs-PR ist blockierender Befund, ohne Vorgabe kein Befund", () => {
  const abnahme = (f: string) => readFileSync(f, "utf8").split('## Phase „Abnahme"')[1]?.split(/^## /m)[0] ?? "";
  const sections: [string, string][] = [
    ["playbooks/factory.md", abnahme(join(REPO_ROOT, "playbooks", "factory.md"))],
    ["workflows/pocock/playbook.md", abnahme(join(REPO_ROOT, "workflows", "pocock", "playbook.md"))],
    ["image/openai/accept.md", readFileSync(join(DIR, "accept.md"), "utf8")],
  ];
  for (const [file, text] of sections) {
    assert.match(text, /Label `nur-entwurf`/, file);
    assert.match(text, /gh issue view \$ISSUE -R "\$REPO" --json labels,body/, file);
    assert.match(text, /„Entwurfs-PR“/, file);
    assert.match(text, /„PR ist ein Entwurf“/, file);
    assert.match(text, /gh pr view <url> --json isDraft/, file);
    assert.match(text, /\*\*blockierende(r)? Befund\*\*/, file);
    assert.match(text, /nie `accepted`[^.]*`rework`[^.]*`unresolved`/, file);
    assert.match(text, /Ohne (diese )?Vorgabe ist ein bereiter PR kein Befund/, file);
  }
});

test("Dockerfile kopiert die OpenAI-Anweisungen neben den Entrypoint", () => {
  assert.match(readFileSync(join(REPO_ROOT, "image", "Dockerfile"), "utf8"), /COPY image\/openai\/ \/factory\/openai\//);
});

type Case = { phase: string; workflow: string; mode: string; stack?: string; heading: RegExp; playbook: string };
const CASES: Case[] = [
  { phase: "check", workflow: "starter-kit", mode: "new", heading: /Anweisung für diesen Lauf: Prüfung/, playbook: join(REPO_ROOT, "playbooks", "factory.md") },
  { phase: "build", workflow: "starter-kit", mode: "new", heading: /Anweisung für diesen Lauf: Bau \(OpenAI/, playbook: join(REPO_ROOT, "playbooks", "factory.md") },
  { phase: "build", workflow: "pocock", mode: "rework", heading: /Bau im Workflow pocock/, playbook: join(REPO_ROOT, "workflows", "pocock", "playbook.md") },
  ...["factory/3", "feature/vorgaenger"].map((stack) => ({ phase: "build", workflow: "pocock", mode: "new", stack,
    heading: /Bau im Workflow pocock/, playbook: join(REPO_ROOT, "workflows", "pocock", "playbook.md") })),
  { phase: "accept", workflow: "pocock", mode: "new", heading: /Anweisung für diesen Lauf: Abnahme/, playbook: join(REPO_ROOT, "workflows", "pocock", "playbook.md") },
];

for (const k of CASES) {
  test(`OpenAI-Lauf ${k.phase}/${k.workflow}: Auftrag = prompt.md + Phasenanweisung, Instruktionen = Playbook + Zusatz, ${k.stack ? `Stapelbasis ${k.stack}` : "Standard-Branch"} bei den Werkzeugen`,
    { skip: isRoot ? "als root nur im Job-Image (image/zugangstrennung-pruefen.sh)" : false }, async () => {
    const d = mkdtempSync(join(tmpdir(), "sf-phase-"));
    const work = join(d, "work"), home = join(d, "home");
    for (const x of [work, home]) mkdirSync(x);
    writeFileSync(join(work, "prompt.md"), "# Auftrag\n- Issue: #7\nAUFTRAG-AUS-PROMPT");
    const remote = bareRepo(d);
    const src = join(d, "src");
    const gitBase = k.stack ?? "main";
    if (k.stack) {
      git(src, "switch", "-c", gitBase);
      git(src, "commit", "--allow-empty", "-m", "Vorgänger");
      git(src, "push", remote, gitBase);
    }
    const baseSha = git(src, "rev-parse", gitBase);
    const gh = fakeGh(d, remote);
    const api = await startFakeApi([
      respond([functionCall("run_command", { command: 'echo "base=$FACTORY_DEFAULT_BRANCH issue=$ISSUE phase=$PHASE"; echo "stack=$FACTORY_BASE_BRANCH sha=$FACTORY_BASE_SHA head=$(git rev-parse HEAD)"' +
        (k.stack ? `; grep -q -- '--base "$FACTORY_BASE_BRANCH"' "$FACTORY_WORK/openai-auftrag.md" && gh pr create -R "$REPO" --head "$BRANCH" --base "$FACTORY_BASE_BRANCH"` : '') }, "c1")]),
      respond([message("fertig")]),
    ]);
    try {
      const r = await runEntrypoint({
        PATH: `${gh.bin}:${IMAGE_BIN}:${process.env.PATH}`, HOME: home, FACTORY_WORK: work,
        REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", MODEL: "gpt-test", PHASE: k.phase, MODE: k.mode, WORKFLOW: k.workflow,
        PROVIDER: "openai", GH_TOKEN: "ghs_synthetisch", OPENAI_API_KEY: "sk-proj-SYNTHETISCH-phase-0000",
        OPENAI_WORKER_TEST_MODE: "1", OPENAI_BASE_URL: api.baseUrl, FACTORY_PLAYBOOK: k.playbook,
        ...(k.stack ? { FACTORY_BASE_BRANCH: gitBase, FACTORY_BASE_SHA: baseSha, FACTORY_STACK_PREDECESSOR: "3" } : {}),
      });
      assert.equal(r.code, 0, r.out);
      const body = api.requests[0].body;
      const playbook = readFileSync(k.playbook, "utf8");
      assert.ok(body.instructions.startsWith(playbook), "Instruktionen beginnen mit dem Playbook");
      assert.ok(body.instructions.includes(readFileSync(join(DIR, "zusatz.md"), "utf8").trim()), "OpenAI-Zusatz angehängt");
      const input = body.input[0].content as string;
      assert.ok(input.startsWith("# Auftrag\n- Issue: #7\nAUFTRAG-AUS-PROMPT"), input);
      assert.match(input, k.heading);
      assert.ok(!input.includes("$ISSUE") && !input.includes("$FACTORY_DEFAULT_BRANCH"), "Platzhalter ersetzt");
      if (k.phase === "build") assert.ok(input.includes("factory/7") && input.includes("`main`"), input);
      const out = api.requests[1].body.input.find((i: any) => i.type === "function_call_output")?.output ?? "";
      assert.ok(out.includes(`base=main issue=7 phase=${k.phase}`), out);
      if (!k.stack) assert.equal(git(join(work, "repo"), "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/main");
      const prBase = join(gh.state, "pr-base");
      assert.deepEqual({
        checkout: git(join(work, "repo"), "rev-parse", "HEAD"),
        werkzeug: out.split("\n").find((line: string) => line.startsWith("stack=")),
        protokoll: r.out.includes(`Basiszweig: ${gitBase} · Basis-SHA: ${baseSha}`),
        prZiel: existsSync(prBase) ? readFileSync(prBase, "utf8").trim() : undefined,
      }, {
        checkout: baseSha,
        werkzeug: `stack=${gitBase} sha=${baseSha} head=${baseSha}`,
        protokoll: true,
        prZiel: k.stack,
      });
    } finally { await api.close(); }
  });
}

test("Ohne PROVIDER startet Claude mit denselben Optionen und erhält den Auftrag per stdin", async () => {
  const d = mkdtempSync(join(tmpdir(), "sf-claude-"));
  const work = join(d, "work"), home = join(d, "home");
  for (const x of [work, home]) mkdirSync(x);
  writeFileSync(join(work, "prompt.md"), "CLAUDE-AUFTRAG");
  const gh = fakeGh(d, bareRepo(d));
  const argsFile = join(d, "claude-args");
  const stdinFile = join(d, "claude-stdin");
  writeFileSync(join(gh.bin, "claude"), `#!/usr/bin/env bash
for a in "$@"; do printf '%s\\0' "$a"; done >> '${argsFile}'
printf '\\n' >> '${argsFile}'
cat > '${stdinFile}'
echo '{"type":"result","result":"fertig","num_turns":1}'
`);
  chmodSync(join(gh.bin, "claude"), 0o755);
  const r = await runEntrypoint({
    PATH: `${gh.bin}:${IMAGE_BIN}:${process.env.PATH}`, HOME: home, FACTORY_WORK: work,
    REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", MODEL: "opus", PHASE: "check", MODE: "new", WORKFLOW: "starter-kit",
    GH_TOKEN: "ghs_synthetisch", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SYNTHETISCH",
  });
  assert.equal(r.code, 0, r.out);
  const calls = readFileSync(argsFile, "utf8").split("\n").filter(Boolean).map((l) => l.split("\0").slice(0, -1));
  const playbook = existsSync("/factory/workflows/starter-kit/playbook.md") ? "/factory/workflows/starter-kit/playbook.md" : "/factory/playbook.md";
  assert.deepEqual(calls, [["-p", "--append-system-prompt-file", playbook, "--add-dir", "/factory/workflows",
    "--model", "opus", "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose"]]);
  assert.equal(readFileSync(stdinFile, "utf8"), "CLAUDE-AUFTRAG");
  // Ausgabe von Claude Code unverändert vorn; dahinter Schritt- und Gesamtzeile des Einzelaufrufs (#86)
  const out = readFileSync(join(work, "claude.jsonl"), "utf8").trim().split("\n");
  assert.equal(out[0], '{"type":"result","result":"fertig","num_turns":1}');
  assert.deepEqual(out.slice(1).map((l) => JSON.parse(l).type), ["factory-step", "result"]);
  // kein OpenAI-Arbeiter, keine OpenAI-Dateien
  assert.ok(!readdirSync(work).some((f) => f.startsWith("openai")), readdirSync(work).join(","));
});

test("Abschluss-Prompts knüpfen gh pr ready an die Entwurfs-Vorgabe des Issues (#116)", () => {
  const prompts = {
    "workflows/pocock/steps/finish.md": readFileSync(join(REPO_ROOT, "workflows", "pocock", "steps", "finish.md"), "utf8"),
    "image/openai/build-pocock.md": readFileSync(join(DIR, "build-pocock.md"), "utf8"),
  };
  for (const [f, t] of Object.entries(prompts)) {
    // Prüfung konkret: Labels und Issue-Text lesen
    assert.match(t, /gh issue view \$ISSUE -R "?\$REPO"? --json labels,body/, f);
    assert.match(t, /`nur-entwurf`/, f);
    assert.match(t, /„Entwurfs-PR“/, f);
    assert.match(t, /„PR ist ein Entwurf“/, f);
    assert.match(t, /Fertig, wenn/, f);
    // mit Vorgabe: kein gh pr ready, PR bleibt Entwurf, trotzdem built
    assert.match(t, /kein `gh pr ready`/, f);
    assert.match(t, /PR bleibt (ein )?Entwurf/, f);
    assert.match(t, /`built` auch (mit|bei) Entwurfs-PR/, f);
    // ohne Vorgabe: wie bisher gh pr ready
    assert.match(t, /Ohne (diese )?Vorgabe[^\n]*`gh pr ready <url>/, f);
  }
});

test("Bau-Prompts ohne pocock legen den PR bei Entwurfs-Vorgabe mit --draft an (#107)", () => {
  const bau = readFileSync(join(REPO_ROOT, "playbooks", "factory.md"), "utf8").split('## Phase „Bau"')[1]?.split(/^## /m)[0] ?? "";
  const prompts = {
    "playbooks/factory.md": bau,
    "image/openai/build.md": readFileSync(join(DIR, "build.md"), "utf8"),
  };
  for (const [f, t] of Object.entries(prompts)) {
    assert.match(t, /gh issue view \$ISSUE -R "?\$REPO"? --json labels,body/, f);
    assert.match(t, /`nur-entwurf`/, f);
    assert.match(t, /„Entwurfs-PR“/, f);
    assert.match(t, /„PR ist ein Entwurf“/, f);
    assert.match(t, /Fertig, wenn/, f);
    // mit Vorgabe: als Entwurf anlegen, nie bereit melden, trotzdem built
    assert.match(t, /Mit dieser Vorgabe[^\n]*`--draft`/, f);
    assert.match(t, /kein `gh pr ready`/, f);
    assert.match(t, /PR bleibt (ein )?Entwurf/, f);
    assert.match(t, /`built` auch (mit|bei) Entwurfs-PR/, f);
  }
});

for (const missing of [false, true]) test(`Claude-Stapelbasis: ${missing ? "fehlende Basis im gepushten Zweig meldet Rückfrage" : "Checkout und Variablen stimmen"}`, async (t) => {
  const d = mkdtempSync(join(tmpdir(), "sf-claude-stack-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const work = join(d, "work"), home = join(d, "home");
  mkdirSync(work); mkdirSync(home);
  writeFileSync(join(work, "prompt.md"), "CLAUDE-STAPELAUFTRAG");
  const remote = bareRepo(d), src = join(d, "src"), branch = "feature/vorgaenger";
  if (missing) git(src, "push", remote, "main:refs/heads/factory/7");
  git(src, "switch", "-c", branch);
  git(src, "commit", "--allow-empty", "-m", "Vorgänger");
  git(src, "push", remote, branch);
  const sha = git(src, "rev-parse", "HEAD");
  const gh = fakeGh(d, remote);
  const claude = join(gh.bin, "claude");
  const seen = join(d, "claude-basis");
  writeFileSync(claude, `#!/usr/bin/env bash
printf '%s\\n' "$FACTORY_DEFAULT_BRANCH" "$FACTORY_BASE_BRANCH" "$FACTORY_BASE_SHA" "$FACTORY_STACK_PREDECESSOR" "$(git rev-parse HEAD)" > '${seen}'
cat >/dev/null
echo '{"type":"result","result":"fertig","num_turns":1}'
`);
  chmodSync(claude, 0o755);
  const r = await runEntrypoint({ PATH: `${gh.bin}:${IMAGE_BIN}:${process.env.PATH}`, HOME: home, FACTORY_WORK: work,
    REPO: "a/b", ISSUE: "7", BRANCH: "factory/7", MODEL: "opus", PROVIDER: "claude", PHASE: missing ? "build" : "check",
    MODE: "new", WORKFLOW: "starter-kit", GH_TOKEN: "ghs_synthetisch", CLAUDE_CODE_OAUTH_TOKEN: "synthetisch",
    FACTORY_BASE_BRANCH: branch, FACTORY_BASE_SHA: sha, FACTORY_STACK_PREDECESSOR: "3" });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`Basiszweig: ${branch} · Basis-SHA: ${sha}`), r.out);
  if (missing) {
    assert.equal(existsSync(seen), false, "Claude wird nicht gestartet");
    assert.equal(JSON.parse(readFileSync(join(work, "status.json"), "utf8")).status, "question");
    assert.match(gh.comments(), /Stapelbasis fehlt im Folge-Zweig|enthält feature\/vorgaenger/);
  } else {
    assert.equal(readFileSync(seen, "utf8"), `main\n${branch}\n${sha}\n3\n${sha}\n`);
  }
});

test("Opus Stapeldoku: Operator findet Beispiel, Git-Version und alle Variablen für die Werkzeuge", () => {
  const stackPath = join(REPO_ROOT, "docs", "stapelzweige.md");
  assert.ok(existsSync(stackPath), "Bedienanleitung für Stapelzweige fehlt");
  const stack = readFileSync(stackPath, "utf8");
  assert.match(stack, /^## Vorgänger\n- #\d+/m);
  assert.match(stack, /Git ≥ 2\.38/);
  const providers = readFileSync(join(REPO_ROOT, "docs", "providers.md"), "utf8");
  for (const name of ["FACTORY_BASE_BRANCH", "FACTORY_BASE_SHA", "FACTORY_STACK_PREDECESSOR"]) {
    assert.equal(providers.split(name).length - 1, 2, name);
  }
});
