import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countPreviewExit, previewDisabledBySetup, previewGaveUpText, previewPhase, previewRecordFor, previewRemovalReason, previewSlots, type PreviewState,
} from "./preview.ts";

const now = Date.parse("2026-12-07T07:00:00Z");
const initial: PreviewState = { sha: "abc", slot: 1, running: false, status: "exited", finishedAt: new Date(now).toISOString() };

test("Drei beendete Previews blockieren kein anderes Repo; laufende und noch nicht beendete Container behalten ihren Slot", () => {
  assert.deepEqual(previewSlots([initial, { ...initial, slot: 2 }, { ...initial, slot: 3 }]), []);
  assert.deepEqual(previewSlots([
    initial, { ...initial, slot: 2, status: "running", running: true },
    { ...initial, slot: 3, status: "created" },
  ]), [2, 3]);
  // Der alte Beleg für Slot 1 und sein neuer Besitzer dürfen keine doppelte Proxy-Route ergeben.
  assert.deepEqual(previewSlots([initial, { ...initial, status: "running", running: true }]), [1]);
});

test("Beendeter gleicher SHA bleibt 30 Minuten zur Diagnose erhalten, dann ist ein neuer Versuch möglich", () => {
  assert.equal(previewRemovalReason(initial, "abc", now), undefined);
  assert.equal(previewRemovalReason(initial, "abc", now + 30 * 60_000 - 1), undefined);
  assert.equal(previewRemovalReason(initial, "abc", now + 30 * 60_000), "abgestürzt");
  assert.equal(previewRemovalReason({ ...initial, finishedAt: "ungültig" }, "abc", now), "abgestürzt");
});

test("Neuer SHA und geschlossener PR umgehen die Wartefrist, laufender gleicher SHA bleibt unangetastet", () => {
  assert.equal(previewRemovalReason(initial, "def", now), "neuer Stand");
  assert.equal(previewRemovalReason(initial, undefined, now), "kein offener PR");
  assert.equal(previewRemovalReason({ ...initial, status: "running", running: true }, "abc", now + 60 * 60_000), undefined);
});

// ---------- Versuchsgrenze je PR-Head-SHA (#45) ----------

const pr = { number: 156, sha: "abc" };
const crash = (id: string, exitCode = 1, oomKilled = false) => ({ id, exitCode, oomKilled });

test("Jeder beendete Container zählt genau einmal; nach dem zweiten wird genau einmal aufgegeben", () => {
  let step = countPreviewExit(previewRecordFor(undefined, pr), crash("c1"));
  assert.equal(step.gaveUpNow, false);
  step = countPreviewExit(step.record, crash("c1")); // derselbe Container im nächsten Abgleich
  assert.deepEqual(step.record.counted, ["c1"]);
  assert.equal(step.gaveUpNow, false);
  step = countPreviewExit(step.record, crash("c2", 137, true));
  assert.equal(step.gaveUpNow, true);
  assert.equal(step.record.gaveUp, true);
  assert.deepEqual(step.record.last, { exitCode: 137, oomKilled: true });
  const given = step.record;
  step = countPreviewExit(given, crash("c2", 137, true));
  assert.equal(step.gaveUpNow, false);
  assert.deepEqual(step.record, given);
});

test("Gespeicherter Zustand gilt nur für dieselbe PR-Nummer und denselben SHA", () => {
  const stored = JSON.parse(JSON.stringify({ pr: 156, sha: "abc", counted: ["c1", "c2"], gaveUp: true, last: { exitCode: 1, oomKilled: false } }));
  assert.deepEqual(previewRecordFor(undefined, pr), { pr: 156, sha: "abc", counted: [], gaveUp: false });
  assert.equal(previewRecordFor(stored, pr).gaveUp, true);
  assert.deepEqual(previewRecordFor(stored, { number: 156, sha: "def" }), { pr: 156, sha: "def", counted: [], gaveUp: false });
  assert.deepEqual(previewRecordFor(stored, { number: 157, sha: "abc" }), { pr: 157, sha: "abc", counted: [], gaveUp: false });
  assert.deepEqual(previewRecordFor({ pr: 156, sha: "abc", counted: "kaputt" }, pr), { pr: 156, sha: "abc", counted: [], gaveUp: false });
});

test("Aufgeben-Text nennt Exitcode, Versuche und nur bestimmbare Phase, keine Logs", () => {
  const base = { pr: 156, sha: "abc", counted: ["c1", "c2"], gaveUp: true };
  assert.equal(previewGaveUpText({ ...base, last: { exitCode: 254, oomKilled: false } }),
    "Vorschau konnte nicht starten (Exitcode 254, nach 2 Versuchen). Kein weiterer Versuch bis zum nächsten Commit.");
  assert.equal(previewGaveUpText({ ...base, last: { exitCode: 137, oomKilled: true, phase: "Installation" } }),
    "Vorschau konnte nicht starten (Exitcode 137, Speichergrenze erreicht, Phase: Installation, nach 2 Versuchen). " +
    "Kein weiterer Versuch bis zum nächsten Commit.");
});

test("Phasenmarke wird nur aus bekannten Werten gelesen", () => {
  assert.equal(previewPhase("install\n"), "Installation");
  assert.equal(previewPhase("start"), "Start");
  assert.equal(previewPhase("beliebiger Inhalt"), undefined);
  assert.equal(previewPhase(null), undefined);
});

// ---------- Ausdrücklich keine Vorschau (#46) ----------

test("setup.json: nur ausdrücklich leeres oder false gesetztes preview schaltet die Vorschau ab", () => {
  assert.equal(previewDisabledBySetup('{"preview": ""}'), true);
  assert.equal(previewDisabledBySetup('{"install": "true", "preview": false}'), true);
  // Fehlender Schlüssel oder fehlende Datei: npm-Standard wie bisher
  assert.equal(previewDisabledBySetup('{"install": "pip install -r requirements.txt"}'), false);
  assert.equal(previewDisabledBySetup(null), false);
  assert.equal(previewDisabledBySetup('{"preview": "npm start"}'), false);
  // Fremder Inhalt: ungültig oder unerwartet geformt zählt wie ein fehlender Schlüssel
  assert.equal(previewDisabledBySetup("{kaputt"), false);
  assert.equal(previewDisabledBySetup('""'), false);
  assert.equal(previewDisabledBySetup('[{"preview": ""}]'), false);
  assert.equal(previewDisabledBySetup('{"preview": null}'), false);
  assert.equal(previewDisabledBySetup('{"preview": 0}'), false);
});

const PREVIEW_SH = join(import.meta.dirname, "..", "image", "preview.sh");
/**
 * Führt image/preview.sh mit gefälschtem `npm` aus: Ein Skript im PATH (und, falls eine Login-Shell den PATH neu setzt,
 * eine exportierte Bash-Funktion gleichen Namens) schreibt nur seine Argumente in `npm.log` und endet mit 0.
 * Die Phasenmarke landet im Testordner statt unter /factory-status.
 */
function runPreviewSh(setup: string | null) {
  const app = mkdtempSync(join(tmpdir(), "sf-preview-sh-"));
  if (setup !== null) { mkdirSync(join(app, ".factory")); writeFileSync(join(app, ".factory", "setup.json"), setup); }
  const fake = mkdtempSync(join(tmpdir(), "sf-preview-fake-"));
  const bin = join(fake, "bin"), status = join(fake, "status"), npmLog = join(fake, "npm.log");
  mkdirSync(bin);
  mkdirSync(status);
  writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${npmLog}'\n`, { mode: 0o755 });
  const r = spawnSync(PREVIEW_SH, [], {
    env: { ...process.env, HOME: fake, PATH: `${bin}:${process.env.PATH}`, "BASH_FUNC_npm%%": `() { '${join(bin, "npm")}' "$@"; }`,
      PREVIEW_APP_DIR: app, PREVIEW_STATUS_DIR: status },
    encoding: "utf8", timeout: 60_000,
  });
  const read = (f: string) => existsSync(f) ? readFileSync(f, "utf8") : "";
  return { ...r, npm: read(npmLog), phase: read(join(status, "phase")) };
}

test("preview.sh: \"\" und false enden ohne Installation und Start, statt auf den npm-Standard zurückzufallen", () => {
  for (const setup of ['{"install": "echo INSTALLIERT", "preview": ""}', '{"install": "echo INSTALLIERT", "preview": false}']) {
    const r = runPreviewSh(setup);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /keine Vorschau vorgesehen/);
    assert.doesNotMatch(r.stdout, /INSTALLIERT|npm/);
    assert.equal(r.npm, "");
    assert.equal(r.phase, "");
  }
});

test("preview.sh: gesetzter Befehl startet, fehlender Schlüssel fällt wie bisher auf den npm-Standard zurück", () => {
  const set = runPreviewSh('{"install": "true", "preview": "echo GESTARTET"}');
  assert.equal(set.status, 0, set.stderr);
  assert.match(set.stdout, /GESTARTET/);
  assert.equal(set.npm, "");
  assert.equal(set.phase, "start\n");
  const missing = runPreviewSh('{"install": "true"}');
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.npm, "run build\nrun start -- -p 3000 -H 0.0.0.0\n");
  const broken = runPreviewSh("{kaputt");
  assert.equal(broken.status, 0, broken.stderr);
  assert.equal(broken.npm, "ci\nrun build\nrun start -- -p 3000 -H 0.0.0.0\n");
});

test("„Keine Vorschau vorgesehen“ bleibt nur für dieselbe PR-Nummer und denselben SHA gemerkt", () => {
  const stored = JSON.parse(JSON.stringify({ pr: 156, sha: "abc", counted: [], gaveUp: false, disabled: true }));
  assert.equal(previewRecordFor(stored, pr).disabled, true);
  assert.deepEqual(previewRecordFor(stored, { number: 156, sha: "def" }), { pr: 156, sha: "def", counted: [], gaveUp: false });
  assert.deepEqual(previewRecordFor({ ...stored, disabled: "ja" }, pr), { pr: 156, sha: "abc", counted: [], gaveUp: false });
});
