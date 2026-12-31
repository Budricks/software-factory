// Anbieterwahl je Auftrag (#6): Format, Berechtigung, Festhalten, Ablehnung ohne Fallback.
// Ausführen: node --test runner/   (ohne GitHub, ohne Docker, ohne echte Zugangsdaten)

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSelection, confirmationBody, decideSelection, extraSelection, parseConfirmation, parseSelectionLines, validateRequests,
  PROVIDER_ERROR_MARK, type SelectionContext,
} from "./selection.ts";
import { HINT_MARK } from "./command.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-selection-"));
const keyFile = () => { const f = join(tmp(), "openai.key"); writeFileSync(f, "sk-test-synthetisch"); chmodSync(f, 0o600); return f; };
const cfg = (extra: Record<string, unknown> = {}) => ({
  model: "opus", openai: { models: ["gpt-6.2-astra", "gpt-6.2-sol"], defaultModel: "gpt-6.2-astra" }, openaiKeyFile: keyFile(), ...extra,
}) as any;
const claudeEnv = { CLAUDE_CODE_OAUTH_TOKEN: "x" };

test("Zusatzstufe hält die Bestätigung fest und nutzt den Standard nur beim Anbieterwechsel", () => {
  const c = cfg({ openai: { models: ["selected", "standard"], defaultModel: "standard" } });
  const selected = { provider: "openai" as const, model: "selected" };
  assert.deepEqual(extraSelection(c, selected), { ok: true, sel: selected });
  assert.deepEqual(extraSelection(c, { provider: "claude", model: "other" }),
    { ok: true, sel: { provider: "openai", model: "standard" } });
  assert.equal(extraSelection(c, { provider: "openai" }).ok, false);
  assert.equal(extraSelection(c, undefined).ok, false);
  for (const invalid of JSON.parse('[{}, {"provider":"unknown"}]')) {
    assert.equal(extraSelection(c, invalid).ok, false);
    assert.equal(decideSelection(ctx({ cascade: true, state: { selection: invalid } }), iss("x")).kind, "error");
  }
  c.openai.models = ["standard"];
  assert.equal(extraSelection(c, selected).ok, false);
});

test("Modellfreigabe erfordert eine Liste und einen gültigen Standard ohne Optionssyntax", () => {
  for (const openai of [{ models: "test-selected", defaultModel: "test" },
    { models: ["--config"], defaultModel: "--config" }, { models: [23], defaultModel: 23 }]) {
    assert.equal(checkSelection(cfg({ openai }), { provider: "openai" }, "pinned").ok, false);
  }
});

// ---------- Format ----------

test("Format: eigene Zeilen factory-provider / factory-model, Groß-/Kleinschreibung und Leerraum egal", () => {
  assert.deepEqual(parseSelectionLines("Bitte bauen.\n\nfactory-provider: openai\nFactory-Model:  gpt-6.2-sol  \nDanke"),
    { providers: ["openai"], models: ["gpt-6.2-sol"] });
  assert.deepEqual(parseSelectionLines("  FACTORY-PROVIDER:OpenAI\r\n"), { providers: ["openai"], models: [] });
});

test("Format: Erwähnungen im Fließtext und in Code-Blöcken zählen nicht", () => {
  assert.deepEqual(parseSelectionLines("Mit factory-provider: openai kann man wählen.\n```\nfactory-provider: openai\n```"),
    { providers: [], models: [] });
  assert.deepEqual(parseSelectionLines(""), { providers: [], models: [] });
});

// ---------- Validierung ----------

const sources = (...xs: [string[], string[]][]) => xs.map(([providers, models]) => ({ providers, models }));

test("Gültig: ohne Angabe Claude, OpenAI mit Standardmodell oder freigegebenem Modell", () => {
  assert.deepEqual(validateRequests(cfg(), []), { ok: true, sel: null });
  assert.deepEqual(validateRequests(cfg(), sources([[], []])), { ok: true, sel: null });
  assert.deepEqual(validateRequests(cfg(), sources([["openai"], []])), { ok: true, sel: { provider: "openai", model: "gpt-6.2-astra" } });
  assert.deepEqual(validateRequests(cfg(), sources([["openai"], ["gpt-6.2-sol"]])), { ok: true, sel: { provider: "openai", model: "gpt-6.2-sol" } });
  // Ausdrücklich Claude: das Modell aus der Config wird mit festgehalten (US-4)
  assert.deepEqual(validateRequests(cfg(), sources([["claude"], []])), { ok: true, sel: { provider: "claude", model: "opus" } });
  // Gleiche Angabe mehrfach (z. B. Issue-Text und Kommentar) ist kein Widerspruch
  assert.deepEqual(validateRequests(cfg(), sources([["openai"], []], [["openai"], ["gpt-6.2-astra"]])),
    { ok: true, sel: { provider: "openai", model: "gpt-6.2-astra" } });
});

const err = (r: ReturnType<typeof validateRequests>) => (r.ok ? "" : r.error);

test("Widersprüchlich: unterschiedliche Anbieter oder Modelle werden abgelehnt", () => {
  assert.match(err(validateRequests(cfg(), sources([["openai"], []], [["claude"], []]))), /widersprüchlich/i);
  assert.match(err(validateRequests(cfg(), sources([["openai", "claude"], []]))), /widersprüchlich/i);
  assert.match(err(validateRequests(cfg(), sources([["openai"], ["gpt-6.2-sol", "gpt-6.2-astra"]]))), /widersprüchlich/i);
});

test("Unbekannter Anbieter und ungültige Werte werden abgelehnt", () => {
  assert.match(err(validateRequests(cfg(), sources([["gemini"], []]))), /Unbekannter Anbieter.*gemini/);
  assert.match(err(validateRequests(cfg(), sources([[""], []]))), /ungültig/i);
  assert.match(err(validateRequests(cfg(), sources([["openai"], ["gpt 6"]]))), /ungültig/i);
  assert.match(err(validateRequests(cfg(), sources([[], ["gpt-6.2-sol"]]))), /factory-model.*ohne.*factory-provider/);
  assert.match(err(validateRequests(cfg(), sources([["claude"], ["sonnet"]]))), /nur für openai/);
});

test("Modell nicht auf der Allowlist bzw. keine Allowlist konfiguriert: abgelehnt", () => {
  assert.match(err(validateRequests(cfg(), sources([["openai"], ["gpt-4o"]]))), /gpt-4o.*nicht freigegeben/);
  assert.match(err(validateRequests(cfg({ openai: undefined }), sources([["openai"], []]))), /keine OpenAI-Modelle freigegeben/);
  assert.match(err(validateRequests(cfg({ openai: { models: ["a"], defaultModel: "b" } }), sources([["openai"], []]))), /Standardmodell/);
  assert.match(err(validateRequests(cfg({ openai: { models: ["a"] } }), sources([["openai"], []]))), /Standardmodell/);
});

// ---------- Bestätigungskommentar ----------

test("Bestätigung: maschinenlesbare Zeile, beim Lesen zurück zur gleichen Auswahl", () => {
  const body = confirmationBody({ provider: "openai", model: "gpt-6.2-sol" });
  assert.match(body, /^provider=openai model=gpt-6\.2-sol$/m);
  assert.deepEqual(parseConfirmation(`<!-- software-factory:provider -->\n${body}`), { provider: "openai", model: "gpt-6.2-sol" });
  assert.deepEqual(parseConfirmation(`<!-- software-factory:provider -->\n${confirmationBody({ provider: "claude" })}`), { provider: "claude" });
  const claude = confirmationBody({ provider: "claude", model: "opus" });
  assert.match(claude, /\*\*Claude\*\*, Modell `opus`/);
  assert.deepEqual(parseConfirmation(`<!-- software-factory:provider -->\n${claude}`), { provider: "claude", model: "opus" });
  assert.equal(parseConfirmation("<!-- software-factory:provider -->\nkaputt"), null);
});

// ---------- Entscheidung vor jedem Start ----------

const FACTORY = "factory-bot";
const ctx = (extra: Partial<SelectionContext> = {}): SelectionContext => ({
  cfg: cfg(), env: claudeEnv, status: "new", state: {},
  trusted: (l) => l === FACTORY || l === "chefin",
  isFactory: (c) => c.author?.login === FACTORY && c.body.includes("<!-- software-factory:"),
  ...extra,
});
const cm = (login: string, body: string) => ({ author: { login }, body, createdAt: "2026-12-06T10:00:00Z" });
const iss = (body: string, comments: any[] = [], author = "chefin") => ({ body, author: { login: author }, comments });
const confirmed = (sel: string) => cm(FACTORY, `<!-- software-factory:provider -->\n### Anbieter festgelegt\n\n${sel}`);
const claimed = cm(FACTORY, "<!-- software-factory:claimed -->\nübernommen");

test("Unvollständige OpenAI-Bestätigung wird in der Kaskade nicht durch den Standard ersetzt", () => {
  const saved = ctx({ cascade: true, state: { selection: { provider: "openai" } } });
  assert.equal(decideSelection(saved, iss("x", [claimed])).kind, "error");
  assert.equal(decideSelection(ctx({ cascade: true }), iss("x", [confirmed("provider=openai"), claimed])).kind, "error");
  assert.equal(decideSelection(ctx({ cascade: true }), iss("factory-provider: openai")).kind, "run");
});

test("Neuer Auftrag ohne Angabe: Claude mit dem Modell aus der Config festgehalten, keine Bestätigung (wie bisher)", () => {
  assert.deepEqual(decideSelection(ctx(), iss("Bitte bauen")), { kind: "run", sel: { provider: "claude", model: "opus" }, confirm: false });
  assert.deepEqual(decideSelection(ctx({ cfg: cfg({ model: "sonnet" }) }), iss("Bitte bauen")),
    { kind: "run", sel: { provider: "claude", model: "sonnet" }, confirm: false });
});

test("Neuer Auftrag mit ausdrücklich Claude: Bestätigung nennt das festgehaltene Modell", () => {
  assert.deepEqual(decideSelection(ctx(), iss("factory-provider: claude")), { kind: "run", sel: { provider: "claude", model: "opus" }, confirm: true });
});

test("Festgehaltenes Claude-Modell gilt in allen Phasen, auch wenn sich cfg.model inzwischen geändert hat (US-4)", () => {
  const changed = cfg({ model: "sonnet" });
  for (const status of RESUME) {
    assert.deepEqual(decideSelection(ctx({ status, cfg: changed, state: { selection: { provider: "claude", model: "opus" } } }), iss("x", [claimed])),
      { kind: "run", sel: { provider: "claude", model: "opus" }, confirm: false }, status);
    // Runner-Zustand verloren, frühe Bestätigung mit Modell: zählt nur, wenn es dem Config-Modell entspricht (kein fremdes Modell per Kommentar)
    assert.deepEqual(decideSelection(ctx({ status }), iss("x", [confirmed("provider=claude model=opus"), claimed])),
      { kind: "run", sel: { provider: "claude", model: "opus" }, confirm: false }, status);
    assert.deepEqual(decideSelection(ctx({ status, cfg: changed }), iss("x", [confirmed("provider=claude model=opus"), claimed])),
      { kind: "run", sel: { provider: "claude" }, confirm: false }, status);
  }
  // Frühe Bestätigung mit fremdem Claude-Modell (könnte ein Job auf einem neuen Issue gepostet haben): Modell zählt nicht
  assert.deepEqual(decideSelection(ctx({ status: "working" }), iss("x", [confirmed("provider=claude model=fremdes-modell"), claimed])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
  assert.deepEqual(decideSelection(ctx(), iss("x", [confirmed("provider=claude model=fremdes-modell")])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
  // Ungültiger festgehaltener Wert: Fehler, kein Fallback
  assert.equal(decideSelection(ctx({ status: "working", state: { selection: { provider: "claude", model: "a b" } } }), iss("x", [claimed])).kind, "error");
});

test("Altauftrag mit festgehaltenem Claude ohne Modell: Modell weiter aus der Config (kompatibel, nicht umgestellt)", () => {
  assert.deepEqual(decideSelection(ctx({ status: "working", cfg: cfg({ model: "sonnet" }), state: { selection: { provider: "claude" } } }), iss("x", [claimed])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
  assert.deepEqual(decideSelection(ctx({ status: "working" }), iss("x", [confirmed("provider=claude"), claimed])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
});

test("Neuer Auftrag mit Auswahl im Issue-Text einer berechtigten Person: bestätigen und festhalten", () => {
  assert.deepEqual(decideSelection(ctx(), iss("factory-provider: openai")),
    { kind: "run", sel: { provider: "openai", model: "gpt-6.2-astra" }, confirm: true });
  assert.deepEqual(decideSelection(ctx(), iss("x", [cm("chefin", "factory-provider: openai\nfactory-model: gpt-6.2-sol")])),
    { kind: "run", sel: { provider: "openai", model: "gpt-6.2-sol" }, confirm: true });
});

test("Auswahl unberechtigter Autoren wird ignoriert (Issue-Text und Kommentare)", () => {
  assert.deepEqual(decideSelection(ctx(), iss("factory-provider: openai", [], "fremd")),
    { kind: "run", sel: { provider: "claude", model: "opus" }, confirm: false });
  assert.deepEqual(decideSelection(ctx(), iss("x", [cm("fremd", "factory-provider: openai")])),
    { kind: "run", sel: { provider: "claude", model: "opus" }, confirm: false });
  // Auch ein widersprechender Kommentar einer fremden Person stört eine gültige Auswahl nicht
  assert.deepEqual(decideSelection(ctx(), iss("factory-provider: openai", [cm("fremd", "factory-provider: claude")])),
    { kind: "run", sel: { provider: "openai", model: "gpt-6.2-astra" }, confirm: true });
  // Issue ohne Autor-Angabe (ältere Abfrage): Text zählt nicht
  assert.deepEqual(decideSelection(ctx(), { body: "factory-provider: openai", comments: [] }),
    { kind: "run", sel: { provider: "claude", model: "opus" }, confirm: false });
});

test("Ungültige Auswahl: Fehler statt Fallback auf Claude", () => {
  const r = decideSelection(ctx(), iss("factory-provider: openai\nfactory-model: gpt-4o"));
  assert.equal(r.kind, "error");
  const c = decideSelection(ctx(), iss("factory-provider: openai", [cm("chefin", "factory-provider: claude")]));
  assert.equal(c.kind, "error");
});

test("Fehlender Zugang für den gewählten Anbieter: Fehler vor dem Start", () => {
  const r = decideSelection(ctx({ cfg: cfg({ openaiKeyFile: join(tmp(), "fehlt.key") }) }), iss("factory-provider: openai"));
  assert.equal(r.kind, "error");
  assert.match(r.kind === "error" ? r.message : "", /Zugangsdatei.*fehlt\.key/);
  const noClaude = decideSelection(ctx({ env: {} }), iss("factory-provider: claude"));
  assert.equal(noClaude.kind, "error");
});

// Alle Phasen/Modi: Status, mit dem tickRepo den nächsten Lauf startet
const RESUME = ["checking", "question", "rejected", "approved", "working", "accepting", "failed", "review"];

test("Festgehaltene Auswahl gilt in allen Phasen und Modi; spätere Kommentare ändern nichts", () => {
  for (const status of RESUME) {
    const i = iss("factory-provider: openai", [
      confirmed("provider=openai model=gpt-6.2-sol"), claimed,
      cm("chefin", "factory-provider: claude"), cm("chefin", "factory-model: gpt-6.2-astra"),
    ]);
    assert.deepEqual(decideSelection(ctx({ status }), i), { kind: "run", sel: { provider: "openai", model: "gpt-6.2-sol" }, confirm: false }, status);
  }
});

test("Auswahl nach Beginn des Auftrags ändert nichts (Altauftrag bleibt Claude)", () => {
  for (const status of RESUME) {
    const i = iss("Bitte bauen", [claimed, cm("chefin", "factory-provider: openai")]);
    assert.deepEqual(decideSelection(ctx({ status }), i), { kind: "run", sel: { provider: "claude" }, confirm: false }, status);
  }
  // Auch nachträglich in den Issue-Text geschrieben
  assert.deepEqual(decideSelection(ctx({ status: "approved" }), iss("factory-provider: openai", [claimed])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
});

test("Altzustand ohne festgehaltene Auswahl → Claude wie bisher (auch ohne claimed-Kommentar)", () => {
  for (const status of RESUME) {
    assert.deepEqual(decideSelection(ctx({ status }), iss("factory-provider: openai")), { kind: "run", sel: { provider: "claude" }, confirm: false });
  }
});

test("Nur Bestätigungen des Factory-Logins zählen; gefälschte Bestätigung wird ignoriert", () => {
  const fake = cm("chefin", "<!-- software-factory:provider -->\nprovider=openai model=gpt-6.2-sol");
  assert.deepEqual(decideSelection(ctx({ status: "approved" }), iss("x", [fake, claimed])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
});

test("Auswahl im Runner-Zustand ohne Bestätigungskommentar: weiter gültig, Bestätigung wird nachgeholt", () => {
  assert.deepEqual(decideSelection(ctx({ status: "working", state: { selection: { provider: "openai", model: "gpt-6.2-sol" } } }), iss("x", [claimed])),
    { kind: "run", sel: { provider: "openai", model: "gpt-6.2-sol" }, confirm: true });
});

test("Festgehaltene Auswahl, aber Modell nicht mehr freigegeben oder Zugang weg: Fehler, kein Fallback", () => {
  const i = iss("x", [confirmed("provider=openai model=gpt-6.2-sol"), claimed]);
  assert.equal(decideSelection(ctx({ status: "working", cfg: cfg({ openai: { models: ["gpt-6.2-astra"], defaultModel: "gpt-6.2-astra" } }) }), i).kind, "error");
  assert.equal(decideSelection(ctx({ status: "working", cfg: cfg({ openaiKeyFile: "/gibt/es/nicht" }) }), i).kind, "error");
});

test("Nach abgelehnter Auswahl (vor dem ersten Lauf) zählt eine korrigierte Angabe", () => {
  const rejected = cm(FACTORY, `<!-- software-factory:failed:check -->\n${PROVIDER_ERROR_MARK}\nAnbieterwahl ungültig`);
  // Der Mensch korrigiert seinen Kommentar und schreibt einen Hinweis → Status failed, Auftrag hat noch nicht begonnen
  const i = iss("x", [cm("chefin", "factory-provider: openai"), rejected, cm("chefin", "Modell korrigiert")]);
  assert.deepEqual(decideSelection(ctx({ status: "failed" }), i), { kind: "run", sel: { provider: "openai", model: "gpt-6.2-astra" }, confirm: true });
  // Sobald ein Lauf begonnen hat (claimed), gilt das nicht mehr
  assert.deepEqual(decideSelection(ctx({ status: "failed" }), iss("x", [claimed, cm("chefin", "factory-provider: openai"), rejected])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
  // Eine gefälschte Fehlermarke eines fremden Kontos öffnet keinen Altauftrag
  const fakeErr = cm("fremd", `${PROVIDER_ERROR_MARK}`);
  assert.deepEqual(decideSelection(ctx({ status: "failed" }), iss("factory-provider: openai", [fakeErr])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
});

test("Hinweis auf eine fehlende Befehlszeile (#131) zählt nicht als Lauf: frühe Bestätigung bleibt gültig", () => {
  const rejected = cm(FACTORY, `<!-- software-factory:failed:check -->\n${PROVIDER_ERROR_MARK}\nAnbieterwahl ungültig`);
  const hint = cm(FACTORY, `${HINT_MARK}\n<!-- zu: chefin@2026-12-06T10:00:00Z -->\nHinweis`);
  const i = iss("x", [rejected, cm("chefin", "korrigiert"), hint, confirmed("provider=openai model=gpt-6.2-sol")]);
  assert.deepEqual(decideSelection(ctx({ status: "failed" }), i), { kind: "run", sel: { provider: "openai", model: "gpt-6.2-sol" }, confirm: false });
});

// ---------- Fälschungssicherheit: der Job hat das Token des Factory-Logins ----------

test("Bestätigung des Factory-Logins nach Beginn des Auftrags (z. B. vom Job gepostet) ändert nichts", () => {
  const forgedOpenai = confirmed("provider=openai model=gpt-6.2-sol");
  const forgedClaude = confirmed("provider=claude");
  for (const status of RESUME) {
    // Altauftrag ohne frühere Bestätigung bleibt Claude, auch wenn danach eine Factory-Bestätigung auftaucht
    assert.deepEqual(decideSelection(ctx({ status }), iss("x", [claimed, forgedOpenai])),
      { kind: "run", sel: { provider: "claude" }, confirm: false }, status);
    // Gültige frühe Bestätigung OpenAI, spätere Factory-Bestätigung Claude → OpenAI
    assert.deepEqual(decideSelection(ctx({ status }), iss("x", [confirmed("provider=openai model=gpt-6.2-astra"), claimed, forgedClaude])),
      { kind: "run", sel: { provider: "openai", model: "gpt-6.2-astra" }, confirm: false }, status);
  }
  // Ohne claimed-Kommentar zählt der erste sonstige Factory-Statuskommentar als Beginn
  const first = cm(FACTORY, "<!-- software-factory:question:check -->\nRückfrage");
  assert.deepEqual(decideSelection(ctx({ status: "question" }), iss("x", [first, forgedOpenai])),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
});

test("Festgehaltener Wert im Runner gewinnt gegen einen abweichenden Bestätigungskommentar", () => {
  const i = iss("x", [confirmed("provider=openai model=gpt-6.2-sol"), claimed]);
  assert.deepEqual(decideSelection(ctx({ status: "working", state: { selection: { provider: "claude" } } }), i),
    { kind: "run", sel: { provider: "claude" }, confirm: false });
  // Festgehalten OpenAI, später gepostete (gefälschte) Bestätigung Claude → OpenAI, keine neue Bestätigung
  assert.deepEqual(decideSelection(ctx({ status: "working", state: { selection: { provider: "openai", model: "gpt-6.2-sol" } } }),
    iss("x", [claimed, confirmed("provider=claude")])),
    { kind: "run", sel: { provider: "openai", model: "gpt-6.2-sol" }, confirm: false });
});

test("Opus2 G6: Stapel-Rückfrage zählt nicht als erster Lauf", () => {
  const q = cm(FACTORY, "<!-- software-factory:stack-question -->\nStapel klären");
  const i = iss("x", [q, confirmed("provider=openai model=gpt-6.2-sol")]);
  assert.deepEqual(decideSelection(ctx({ status: "approved" }), i), { kind: "run", sel: { provider: "openai", model: "gpt-6.2-sol" }, confirm: false });
});

test("Codex-Meldung zählt nicht als erster Lauf (#172)", () => {
  const i = iss("x", [cm(FACTORY, "<!-- software-factory:codex -->\n### Codex-Prüfung nicht ausgeführt"), confirmed("provider=openai model=gpt-6.2-sol")]);
  assert.deepEqual(decideSelection(ctx({ status: "approved" }), i), { kind: "run", sel: { provider: "openai", model: "gpt-6.2-sol" }, confirm: false });
});
