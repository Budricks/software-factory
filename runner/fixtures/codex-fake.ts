// Attrappe der isolierten Codex-Prüfung für Tests des Runners: startet keinen Prozess, legt aber wie das Original Berichte ab.
// Einsatz: `const codex = fakeCodex(t)`, Durchlauf fahren, `codex.last().end("FAIL", "Befund …")`, nächster Durchlauf wertet aus.

import { join } from "node:path";
import type { TestContext } from "node:test";
import { forgetCodexReviews, setCodexRunner, type CodexRunner } from "../codex-station.ts";
import type { CodexReviewResult, NotRunReason } from "../codex-review.ts";
import { createPrivate, redactProtocol } from "../protocol.ts";

type Input = Parameters<CodexRunner["start"]>[0];
type Isolation = Parameters<CodexRunner["start"]>[1];
export type FakeReview = {
  input: Input; isolation: Isolation; aborted: boolean;
  /** Endet mit Urteil; `text` steht im Bericht (geschwärzt wie im Original) */
  end: (outcome: "PASS" | "FAIL" | "unklar", text?: string) => void;
  notRun: (reason: NotRunReason, detail: string) => void;
};

export function fakeCodex(t: TestContext) {
  const usage = { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: null, outputTokens: 50, reasoningTokens: null, totalTokens: 1050 };
  const fake = {
    reviews: [] as FakeReview[],
    /** Reihenfolge der Aufrufe: `stop`, `cleanup`, `start` */
    calls: [] as string[],
    /** false: Ein verwaister Codex ließ sich nicht beenden */
    orphansGone: true,
    /** true: Ein Abbruch wirkt erst, wenn der Test die Prüfung mit `notRun` beendet */
    slowAbort: false,
    /** Angaben aller Aufrufe zum Aufräumen */
    isolations: [] as Isolation[],
    last: () => fake.reviews[fake.reviews.length - 1],
    /** Harter Abbruch des Runners: Das Wissen über laufende Prüfungen geht verloren, Dateien bleiben */
    crash: () => forgetCodexReviews(),
  };
  const runner: CodexRunner = {
    stopOrphans: async (cfg) => { fake.isolations.push(cfg); fake.calls.push("stop"); return fake.orphansGone; },
    cleanup: async (cfg) => { fake.isolations.push(cfg); fake.calls.push("cleanup"); return []; },
    start(input, isolation) {
      fake.calls.push("start");
      let result: CodexReviewResult | null = null;
      let resolve!: (r: CodexReviewResult) => void;
      const done = new Promise<CodexReviewResult>((r) => { resolve = r; });
      const common = { pr: input.pr, headSha: input.headSha, round: input.round, risk: "C" as const, usage, costUsd: null, durationMs: 90_000 };
      const finish = (r: CodexReviewResult) => { if (!result) { result = r; resolve(r); } };
      const review: FakeReview = {
        input, isolation, aborted: false,
        end(outcome, text = "Keine Befunde.") {
          const reportPath = join(input.reportDir, `codex-pr${input.pr}-r${input.round}.txt`);
          if (!createPrivate(reportPath, redactProtocol(`Kopf: ${input.headSha}\n\n${text}\nURTEIL: ${outcome}\n`, input.secrets ?? []))) throw Error("Bericht gibt es schon");
          finish({ ...common, outcome, reason: null, detail: null, reportPath });
        },
        notRun: (reason, detail) => finish({ ...common, outcome: "nicht ausgeführt", reason, detail, reportPath: null, usage: null }),
      };
      fake.reviews.push(review);
      return { done, result: () => result, abort: () => { review.aborted = true; if (!fake.slowAbort) review.notRun("abgebrochen", "Die Prüfung wurde abgebrochen."); } };
    },
  };
  setCodexRunner(runner);
  t.after(() => { setCodexRunner(null); forgetCodexReviews(); });
  return fake;
}
