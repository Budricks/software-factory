import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dependencies, selectBase, nextTarget, moveStack, type Card, type Move, type StackPr } from "./stack.ts";
import { prepareStackPush } from "./stack-git.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const base = (n: number) => n ? `factory/${n}` : "main";
const pr = (n: number, parent = 0, merged = false): StackPr => ({
  number: 100 + n, head: base(n), sha: sha(n), base: base(parent), state: merged ? "merged" : "open",
  mergeSha: merged ? sha(100 + n) : undefined, body: parent ? `Stapel-Vorgänger: #${parent}` : "",
});
const card = (n: number, deps: number[] = [], parent = 0): Card => ({ deps, pr: pr(n, parent), sha: sha(n) });
const choose = (deps: number[], cards: Record<number, Card>) => selectBase(99, deps, "main", async (n) => cards[n]);

test("expliziter Abschnitt vor nativen Abhängigkeiten, nur lokale Karten", () => {
  assert.deepEqual(dependencies("## Vorgänger\n- #4, #5\n- fremd/repo#7\n\n## Ziel\n#6", [1], "eigen/repo"), [4, 5]);
  assert.deepEqual(dependencies("### **Abhängigkeit**\n8\n- eigen/repo#9", [], "eigen/repo"), [8, 9]);
  assert.deepEqual(dependencies("Sonstiger Text mit #4", [1], "eigen/repo"), [1]);
});

test("ohne Vorgänger und nach Merge in main unveränderte Standardbasis", async () => {
  assert.deepEqual(await choose([], {}), { branch: "main" });
  assert.deepEqual(await choose([1], { 1: { ...card(1), pr: pr(1, 0, true), stopped: true } }), { branch: "main" });
});

test("offener Vorgänger und zwei vergleichbare Vorgänger, inklusive Basis-SHA", async () => {
  assert.deepEqual(await choose([1], { 1: card(1) }), { branch: base(1), predecessor: 1, sha: sha(1) });
  assert.deepEqual(await choose([1], { 1: { deps: [], sha: sha(1) } }), { branch: base(1), predecessor: 1, sha: sha(1) });
  assert.deepEqual(await choose([1, 2], { 1: card(1), 2: card(2, [1], 1) }), { branch: base(2), predecessor: 2, sha: sha(2) });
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

test("Nachzug geht genau eine Ebene: A nach main, B nach A oder B nach main", () => {
  assert.deepEqual(nextTarget(pr(1, 0, true), "main"), { branch: "main" });
  assert.equal(nextTarget(pr(2, 1), "main"), undefined);
  assert.deepEqual(nextTarget(pr(2, 1, true), "main"), { branch: base(1), predecessor: 1 });
  assert.deepEqual(nextTarget(pr(2, 0, true), "main"), { branch: "main" });
});

for (const conflict of [false, true]) {
  test(`Nachzug mit lokalem Remote: ${conflict ? "Konflikt ohne Eingriff" : "Fast-Forward, Zielwechsel und Teilzustand"}`, async () => {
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
      git("checkout", "-q", "main"); git("merge", "--ff-only", base(1));
      await put(conflict ? "datei" : "neu", "Ziel"); const destination = git("rev-parse", "HEAD");
      git("push", "-q", remote, "main", base(1), base(2));
      let current = { ...pr(2, 1), sha: head }; let reject = true; let pushes = 0; let edits = 0;
      let saved: Move | undefined;
      const io = {
        read: async () => current,
        prepare: async (move: Move) => {
          const p = await prepareStackPush(remote, move, async (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
          return { ...p, push: async () => { await p.push(); pushes++; current = { ...current, sha: p.sha }; } };
        },
        ref: async (branch: string) => git("--git-dir=" + remote, "rev-parse", `refs/heads/${branch}`),
        save: (move: Move) => { saved = move; },
        edit: async () => { edits++; if (reject) throw Error("Zieländerung abgelehnt"); current = { ...current, base: "main" }; },
      };
      const move = { child: 2, pr: current.number, from: base(1), to: "main", head, oldBase, targetSha: destination, mergeSha: oldBase };
      const result = await moveStack(move, io);
      if (conflict) {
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
