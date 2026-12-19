// Befehlszeilen im Issue (#131): reine Erkennung, ohne GitHub und Docker.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANGE_COMMAND, hasCommandLine, RETRY_COMMAND } from "./command.ts";

test("Befehl zählt nur als eigene Zeile, Leerraum drumherum erlaubt", () => {
  assert.equal(CHANGE_COMMAND, "factory-change");
  assert.equal(RETRY_COMMAND, "factory-retry");
  assert.equal(hasCommandLine("factory-change", "factory-change"), true);
  assert.equal(hasCommandLine("Bitte die Farbe ändern.\r\n  factory-change \t\nDanke", "factory-change"), true);
  assert.equal(hasCommandLine("Bitte factory-change machen", "factory-change"), false);
  assert.equal(hasCommandLine("`factory-change`", "factory-change"), false);
  assert.equal(hasCommandLine("factory-change-now", "factory-change"), false);
  assert.equal(hasCommandLine("factory-retry", "factory-change"), false, "der jeweils andere Befehl zählt nicht");
});

// Die Factory-Meldung, mit der ein Auftrag in `review` endet, nennt die Befehlszeile (image/bin/factory-report)

function report(stage: string): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-report-"));
  // Gefälschtes gh: Issue-Kommentar mitschreiben, alles andere still beantworten
  writeFileSync(join(dir, "gh"), '#!/bin/sh\nif [ "$1 $2" = "issue comment" ]; then cat > "$FAKE_DIR/comment"; fi\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(dir, "befund.md"), "Befund");
  execFileSync("bash", [join(import.meta.dirname, "..", "image", "bin", "factory-report"), stage, "fertig", "--pr", "https://x/pull/1",
    "--body-file", join(dir, "befund.md")], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, FACTORY_WORK: dir, REPO: "a/b", ISSUE: "7", PHASE: "accept" },
  });
  return readFileSync(join(dir, "comment"), "utf8");
}

test("Meldung bei Review nennt `factory-change` als eigene Zeile", () => {
  for (const stage of ["review", "unresolved"]) {
    const body = report(stage);
    assert.match(body, /^<!-- software-factory:review:accept -->/, stage);
    assert.ok(hasCommandLine(body, CHANGE_COMMAND), `${stage}: ${body}`);
  }
});

test("Meldung bei Fehlschlag nennt `factory-retry` als eigene Zeile", () => {
  const body = report("failed");
  assert.match(body, /^<!-- software-factory:failed:accept -->/);
  assert.ok(hasCommandLine(body, RETRY_COMMAND), body);
});
