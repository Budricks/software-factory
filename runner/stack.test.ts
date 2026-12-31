import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explicitDependencies, selectBase, nextTarget, moveStack, type Card, type Move, type StackPr } from "./stack.ts";
import { prepareStackPush } from "./stack-git.ts";
import { predecessorPr } from "./stack-github.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const base = (n: number) => n ? `factory/${n}` : "main";
const pr = (n: number, parent = 0, merged = false): StackPr => ({
  number: 100 + n, head: base(n), sha: sha(n), base: base(parent), state: merged ? "merged" : "open",
  mergeSha: merged ? sha(100 + n) : undefined, body: parent ? `Stapel-Vorgänger: #${parent}` : "",
});
const card = (n: number, deps: number[] = [], parent = 0): Card => ({ deps, pr: pr(n, parent), sha: sha(n) });
const choose = (deps: number[], cards: Record<number, Card>) => selectBase(99, deps, "main", async (n) => cards[n],
  async (commit, branch) => Object.values(cards).some(({ pr }) => pr?.base === branch && pr.mergeSha === commit));

test("Vorgänger-Abschnitt liest nur lokale Karten; alter Alias nur für bestehende Stapel", () => {
  assert.deepEqual(explicitDependencies("## Vorgänger\n- #4, #5\n- fremd/repo#7\n\n## Ziel\n#6", "eigen/repo"), [4, 5]);
  const alias = "### **Abhängigkeit**\n8\n- eigen/repo#9";
  assert.equal(explicitDependencies(alias, "eigen/repo"), undefined);
  assert.deepEqual(explicitDependencies(alias, "eigen/repo", true), [8, 9]);
  assert.deepEqual(explicitDependencies(`${alias}\n## Vorgänger\n- #1`, "eigen/repo"), [1]);
  assert.equal(explicitDependencies("Sonstiger Text mit #4", "eigen/repo"), undefined);
});

test("ohne Vorgänger und nach Merge in main unveränderte Standardbasis", async () => {
  assert.deepEqual(await choose([], {}), { branch: "main" });
  assert.deepEqual(await choose([1], { 1: { ...card(1), pr: pr(1, 0, true), stopped: true } }), { branch: "main" });
});

test("offener Vorgänger und zwei vergleichbare Vorgänger, inklusive Basis-SHA", async () => {
  assert.deepEqual(await choose([1], { 1: card(1) }), { branch: base(1), predecessor: 1, sha: sha(1), openPredecessors: [1] });
  assert.match((await choose([1], { 1: { deps: [], sha: sha(1) } })).reason!, /keinen offenen PR/);
  assert.match((await choose([1], { 1: { ...card(1), running: true } })).reason!, /laufenden Job/);
  assert.deepEqual(await choose([1, 2], { 1: card(1), 2: card(2, [1], 1) }), { branch: base(2), predecessor: 2, sha: sha(2), openPredecessors: [1, 2] });
});

test("verschiedene Stapel, Tiefe > 3, Zyklen und geschlossene/abgelehnte Vorgänger blockieren", async () => {
  assert.match((await choose([1, 2], { 1: card(1), 2: card(2) })).reason!, /verschiedenen Stapeln/);
  assert.match((await choose([3], { 1: card(1), 2: card(2, [1], 1), 3: card(3, [2], 2) })).reason!, /drei Ebenen/);
  assert.match((await choose([1], { 1: card(1, [1]) })).reason!, /Zyklus/);
  for (const c of [{ ...card(1), stopped: true }, { ...card(1), pr: { ...pr(1), state: "closed" as const } }]) {
    const result = await choose([1], { 1: c });
    assert.match(result.reason!, /#1.*ohne Merge/);
    assert.equal(result.question, true);
  }
});

const stackOf = (n: number): Record<number, Card> => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, card(i + 1, i ? [i] : [], i)]));
/** Prüfstation an: vier Karten; `passed` nennt die Vorgänger mit PASS genau für PR 100+n und Kopf sha(n) */
const checked = (deps: number[], cards: Record<number, Card>, passed: number[]) => selectBase(99, deps, "main", async (n) => cards[n],
  async (commit, branch) => Object.values(cards).some(({ pr }) => pr?.base === branch && pr.mergeSha === commit),
  { maxCards: 4, hasPass: (n, pr, head) => passed.includes(n) && pr === 100 + n && head === sha(n) });

test("Prüfstation an: vier Karten erlaubt, die fünfte wartet ohne Rückfrage", async () => {
  assert.deepEqual(await checked([3], stackOf(3), [1, 2, 3]), { branch: base(3), predecessor: 3, sha: sha(3), openPredecessors: [1, 2, 3] });
  const fifth = await checked([4], stackOf(4), [1, 2, 3, 4]);
  assert.match(fifth.reason!, /tiefer als vier Karten/);
  assert.equal(fifth.question, false);
});

test("Prüfstation an: jeder offene Vorgänger der Kette braucht ein PASS für den Kopf, auf dem gebaut wird", async () => {
  for (const missing of [1, 2, 3]) {
    const r = await checked([3], stackOf(3), [1, 2, 3].filter((n) => n !== missing));
    assert.match(r.reason!, new RegExp(`PASS fehlt.*#${missing} \\(`));
    assert.deepEqual([r.question, r.awaitsPass, r.branch, r.predecessor], [false, true, base(3), 3]);
  }
  const moved = stackOf(2);
  moved[1] = { ...moved[1], sha: sha(50), pr: { ...pr(1), sha: sha(50) } };
  assert.match((await checked([2], moved, [1, 2])).reason!, /PASS fehlt.*#1 \(/, "neuer Kopf nach PASS");
});

test("Prüfstation an: gemergte Vorgänger brauchen kein PASS und zählen nicht zur Tiefe", async () => {
  const cards = { ...stackOf(5), 1: { ...card(1), pr: pr(1, 0, true), stopped: true }, 2: card(2, [1]) };
  assert.match((await checked([5], cards, [2, 3, 4, 5])).reason!, /tiefer als vier Karten/);
  assert.deepEqual(await checked([4], cards, [2, 3, 4]), { branch: base(4), predecessor: 4, sha: sha(4), openPredecessors: [2, 3, 4] });
});

test("Prüfstation an: Zyklen werden abgelehnt, auch über die neue Karte und ohne PASS", async () => {
  for (const cards of [{ 1: card(1, [1]) }, { 1: card(1, [99]) }, { 1: card(1, [2], 2), 2: card(2, [3], 3), 3: card(3, [1], 1) }] as Record<number, Card>[]) {
    for (const r of [await checked([1], cards, []), await checked([1], cards, [1, 2, 3]), await choose([1], cards)]) {
      assert.match(r.reason!, /Zyklus/);
      assert.equal(r.question, true);
    }
  }
});

for (const history of ["A zuerst in main", "B zuerst in A, dann A in main", "B nur in A", "B-SHA unbekannt"] as const) {
  test(`Codex Historie: ${history}, auch mit mehreren Vorgängern und drei Ebenen`, async () => {
    const a = { ...card(1), pr: history === "B nur in A" ? pr(1) : pr(1, 0, true) };
    const b = { ...card(2, [1], 1), pr: { ...pr(2, 1, true), mergeSha: history === "B-SHA unbekannt" ? undefined : sha(102) } };
    const cards = { 1: a, 2: b, 3: card(3, [1, 2], history === "B nur in A" ? 1 : 0) };
    const included = async (commit: string, branch: string) => branch === base(1) ||
      (branch === "main" && (commit === sha(101) || history === "B zuerst in A, dann A in main"));
    const select = (deps: number[]) => selectBase(99, deps, "main", async (n) => cards[n as keyof typeof cards], included);
    for (const deps of [[2], [1, 2], [2, 1], [1, 2, 3]]) {
      const basis = await select(deps);
      if (history === "B zuerst in A, dann A in main") {
        assert.equal(basis.reason, undefined);
        assert.equal(basis.branch, deps.includes(3) ? base(3) : "main");
      } else if (history === "B nur in A") {
        assert.equal(basis.reason, undefined);
        assert.equal(basis.branch, deps.includes(3) ? base(3) : base(1));
      } else {
        assert.match(basis.reason ?? "", /Vorgänger #2.*nicht nachweislich/);
      }
    }
  });
}

test("Nachzug geht genau eine Ebene und verlangt ein eindeutig zugeordnetes Zwischenziel", async () => {
  const branch = "feature/vorgaenger";
  const load = async () => ({ ...card(1), pr: { ...pr(1), head: branch } });
  assert.deepEqual(await nextTarget(pr(1, 0, true), "main", [], load), { branch: "main" });
  assert.equal(await nextTarget(pr(2, 1), "main", [1], load), undefined);
  assert.deepEqual(await nextTarget(pr(2, 1, true), "main", [1], async () => card(1)), { branch: base(1), predecessor: 1 });
  assert.deepEqual(await nextTarget(pr(2, 0, true), "main", [], load), { branch: "main" });
  const merged = { ...pr(2, 1, true), base: branch };
  assert.deepEqual(await nextTarget(merged, "main", [1], load), { branch, predecessor: 1 });
  assert.equal(await nextTarget(merged, "main", [], load), undefined);
  assert.equal(await nextTarget(merged, "main", [1, 3], load), undefined);
  assert.deepEqual(await choose([2], { 1: await load(), 2: { deps: [1], pr: merged } }), { branch, predecessor: 1, sha: sha(1), openPredecessors: [1] });
});

for (const { conflict, intermediate, clean } of [{ clean: true }, {}, { conflict: true }, { intermediate: base(9) }, { intermediate: "feature/vorgaenger" }] as
    { conflict?: boolean; intermediate?: string; clean?: boolean }[]) {
  test(`Nachzug mit lokalem Remote: ${intermediate ?? (clean ? "A dann B nach main" : conflict ? "Konflikt ohne Eingriff" : "Fast-Forward, Zielwechsel und Teilzustand")}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-stack-test-"));
    const remote = join(dir, "remote.git");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const put = async (file: string, value: string) => { const { writeFileSync } = await import("node:fs"); writeFileSync(join(dir, file), value); git("add", file); git("commit", "-qm", value); };
    try {
      git("init", "-qb", "main"); git("init", "-q", "--bare", remote);
      git("config", "user.email", "factory@example.test"); git("config", "user.name", "Factory Test");
      await put("datei", "Basis"); git("checkout", "-qb", base(1)); await put("a", "Vorgänger");
      const oldBase = git("rev-parse", "HEAD");
      git("checkout", "-qb", base(2)); await put("datei", "Folge"); const head = git("rev-parse", "HEAD");
      git("checkout", "-qb", base(3)); await put("c", "Dritte Karte"); const third = git("rev-parse", "HEAD");
      git("checkout", "-q", "main"); const main = git("rev-parse", "HEAD");
      if (intermediate) git("checkout", "-qb", intermediate);
      git("merge", "--ff-only", base(1));
      await put(conflict ? "datei" : "neu", "Ziel"); const destination = git("rev-parse", "HEAD");
      const target = await nextTarget({ ...pr(1, 0, true), base: intermediate ?? "main" }, "main", intermediate ? [9] : [],
        async () => ({ ...card(9), pr: { ...pr(9), head: intermediate! }, sha: destination }));
      assert.deepEqual(target, intermediate ? { branch: intermediate, predecessor: 9 } : { branch: "main" });
      git("push", "-q", remote, "main", base(1), base(2), base(3), ...(intermediate ? [intermediate] : []));
      let current = { ...pr(2, 1), sha: head }; let reject = !clean && !intermediate; let pushes = 0; let edits = 0;
      let saved: Move | undefined;
      const fetchLimits: (number | undefined)[] = [];
      const io = {
        read: async () => current,
        prepare: async (move: Move) => {
          const p = await prepareStackPush(remote, move, async (args, cwd, timeoutMs) => {
            if (args.includes("fetch")) fetchLimits.push(timeoutMs);
            return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          });
          return { ...p, push: async () => { await p.push(); pushes++; current = { ...current, sha: p.sha }; } };
        },
        ref: async (branch: string) => git("--git-dir=" + remote, "rev-parse", `refs/heads/${branch}`),
        save: (move: Move) => { saved = move; },
        edit: async (_pr: number, target: string) => { edits++; if (reject) throw Error("Zieländerung abgelehnt"); current = { ...current, base: target }; },
      };
      const move = { child: 2, pr: current.number, from: base(1), to: target!.branch, head, oldBase, targetSha: destination, mergeSha: oldBase };
      const result = await moveStack(move, io);
      assert.equal(await io.ref(base(3)), third, "C bleibt unverändert auf B");
      if (clean) {
        assert.deepEqual(fetchLimits, [300_000], "große Remotes: fünf Minuten für Git-Fetch");
        assert.equal(result, undefined); assert.equal(current.base, "main");
        assert.equal(pushes, 1); assert.equal(edits, 1);
        const newB = current.sha;
        git("fetch", "-q", remote, base(2)); git("merge", "--ff-only", "FETCH_HEAD");
        git("push", "-q", remote, "main"); // Simulierter menschlicher Merge im lokalen Test-Remote.
        const targetC = await nextTarget(pr(2, 0, true), "main", [1], async () => card(1));
        current = { ...pr(3, 2), sha: third };
        assert.equal(await moveStack({ child: 3, pr: current.number, from: base(2), to: targetC!.branch, head: third,
          oldBase: head, targetSha: newB, mergeSha: newB }, io), undefined);
        assert.equal(current.base, "main"); assert.equal(pushes, 2); assert.equal(edits, 2);
        git("--git-dir=" + remote, "merge-base", "--is-ancestor", third, current.sha);
        git("--git-dir=" + remote, "merge-base", "--is-ancestor", newB, current.sha);
      } else if (intermediate) {
        assert.equal(result, undefined); assert.equal(current.base, intermediate);
        assert.equal(pushes, 1); assert.equal(edits, 1);
        git("--git-dir=" + remote, "merge-base", "--is-ancestor", destination, current.sha);
        assert.equal(await io.ref("main"), main);
        assert.equal(await io.ref(intermediate), destination);
        assert.equal(await io.ref(base(1)), oldBase);
      } else if (conflict) {
        assert.match(result!, /Konflikt/); assert.equal(pushes, 0); assert.equal(edits, 0); assert.equal(saved, undefined);
        assert.equal(await io.ref(base(2)), head);
      } else {
        assert.match(result!, /PR #102/); assert.match(result!, new RegExp(current.sha)); assert.match(result!, /main/);
        assert.equal(pushes, 1); assert.equal(edits, 1); assert.equal(current.base, base(1));
        git("--git-dir=" + remote, "merge-base", "--is-ancestor", head, current.sha);
        git("--git-dir=" + remote, "merge-base", "--is-ancestor", destination, current.sha);
        assert.equal(await io.ref("main"), destination);
        assert.equal(await io.ref(base(1)), oldBase);
        await moveStack(saved!, io); assert.equal(edits, 1, "keine Zieländerung ohne Bestätigung");
        current = { ...current, state: "closed" }; reject = false;
        assert.match((await moveStack(saved!, io, true))!, /nicht (mehr )?offen/); assert.equal(edits, 1);
        current = { ...current, state: "open" };
        assert.equal(await moveStack(saved!, io, true), undefined); assert.equal(current.base, "main");
        assert.equal(pushes, 1); assert.equal(edits, 2);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("Opus2 G2: eindeutiger abweichender PR trotz vieler Erwähnungen und zweiter Timeline-Seite", async () => {
  const mention = (number: number) => ({ event: "cross-referenced", source: { issue: { number, pull_request: { url: `https://api.github.com/repos/a/b/pulls/${number}` } } } });
  const result = await predecessorPr(async ([, path]) => {
    if (path.includes("/pulls?")) return "[]";
    if (path.endsWith("&page=1")) return JSON.stringify([...Array.from({ length: 21 }, (_, i) => mention(i + 10)), ...Array(79).fill({ event: "labeled" })]);
    if (path.endsWith("&page=2")) return JSON.stringify([mention(42)]);
    const number = Number(path.split("/").at(-1));
    return JSON.stringify({ number, state: "open", head: { ref: "feature/a", sha: sha(1), repo: { full_name: "a/b" } },
      base: { ref: "main", repo: { full_name: "a/b" } }, body: number === 42 ? "Closes #1" : "Erwähnung #1" });
  }, "a/b", 1);
  assert.equal(result?.number, 42);
});
