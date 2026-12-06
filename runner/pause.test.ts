// Budgetfehler pausieren den Auftrag (#8): reine Entscheidungen, ohne GitHub und Docker.

import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePaused, failureStage, hasResumeCommand, pauseNotice, resumeNotice } from "./pause.ts";

const c = (login: string, body: string, createdAt = "2026-12-06T10:00:00Z") => ({ author: { login }, body, createdAt });

test("Budgetfehler des Anbieters → pausiert, alles andere → fehlgeschlagen", () => {
  assert.equal(failureStage({ errorKind: "budget" }), "paused");
  for (const k of ["access", "model", "request", "rate_limit", "api", "timeout", "other", undefined] as const) {
    assert.equal(failureStage({ errorKind: k }), "failed", String(k));
  }
  // Hat der Runner den Lauf selbst beendet (z. B. Zeitlimit), zählt das nicht als Budgetfehler
  assert.equal(failureStage({ errorKind: "budget" }, "Zeitlimit von 90 Minuten überschritten."), "failed");
});

test("Fortsetzungsbefehl nur als eigene Zeile `factory-resume`", () => {
  assert.equal(hasResumeCommand("factory-resume"), true);
  assert.equal(hasResumeCommand("Guthaben aufgeladen.\n  factory-resume  \nDanke"), true);
  assert.equal(hasResumeCommand("Bitte weiter"), false);
  assert.equal(hasResumeCommand("Mach kein factory-resume, erst morgen"), false);
  assert.equal(hasResumeCommand("`factory-resume`"), false);
  assert.equal(hasResumeCommand("factory-resume-now"), false);
});

test("pausierter Auftrag wartet ohne ausdrücklichen Befehl – auch bei anderen Kommentaren", () => {
  assert.deepEqual(decidePaused([], { phase: "build" }), { action: "wait" });
  assert.deepEqual(decidePaused([c("alex", "Bitte einfach nochmal versuchen")], { phase: "build" }), { action: "wait" });
});

test("ausdrücklicher Befehl einer berechtigten Person setzt in der pausierten Phase fort", () => {
  // Die Liste enthält nur berechtigte Kommentare nach dem letzten Factory-Kommentar (humanCommentsSinceFactory)
  const d = decidePaused([c("alex", "Hinweis"), c("bob", "Guthaben ist aufgeladen\nfactory-resume", "2026-12-06T11:00:00Z")], { phase: "accept" });
  assert.deepEqual(d, { action: "resume", phase: "accept", by: "bob", at: "2026-12-06T11:00:00Z", logged: false });
  assert.deepEqual(decidePaused([c("bob", "factory-resume")], {}), { action: "resume", phase: "build", by: "bob", at: "2026-12-06T10:00:00Z", logged: false });
});

test("Fortsetzung schon protokolliert (Start danach gescheitert): erneut starten, ohne zweites Protokoll", () => {
  assert.deepEqual(decidePaused([], { status: "resumed", phase: "check" }), { action: "resume", phase: "check", by: "", at: "", logged: true });
  assert.deepEqual(decidePaused([], { status: "paused", phase: "check" }), { action: "wait" });
});

test("Hinweis beim Pausieren ist eindeutig: Grund, kein Wechsel, kein automatisches Weiter, Befehl", () => {
  const t = pauseNotice("build", "OpenAI", "Guthaben/Kontingent bei OpenAI erschöpft (HTTP 429, insufficient_quota): …");
  assert.match(t, /pausiert/i);
  assert.match(t, /insufficient_quota/);
  assert.match(t, /kein(en)? automatischen? Anbieterwechsel/i);
  assert.match(t, /nicht automatisch/i);
  assert.match(t, /^factory-resume$/m);
});

test("Fortsetzung wird protokolliert: wer, wann, welche Phase", () => {
  const t = resumeNotice({ by: "bob", at: "2026-12-06T11:00:00Z", phase: "build" });
  assert.match(t, /@?bob/);
  assert.match(t, /2026-12-06T11:00:00Z/);
  assert.match(t, /Umsetzung|build/);
});
