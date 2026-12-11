// Tests für die Aufbewahrung des Claude-Protokolls je Lauf (runner/protocol.ts). Nur erfundene Zugangswerte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepProtocol, protocolRetention, redactProtocol, DEFAULT_PROTOCOL_RETENTION } from "./protocol.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-protocol-"));
const setup = (content?: string) => {
  const jobDir = tmp();
  const runsDir = join(tmp(), "runs");
  if (content !== undefined) writeFileSync(join(jobDir, "claude.jsonl"), content);
  return { jobDir, runsDir };
};
const line = (o: object) => JSON.stringify(o) + "\n";

test("Zwei Läufe desselben Issues ergeben zwei getrennte Kopien, die erste bleibt unverändert", () => {
  const { jobDir, runsDir } = setup(line({ type: "result", result: "erster Lauf" }));
  const first = keepProtocol({ jobDir, runsDir, base: "2026-12-11T10-00-00-000Z__a__b__7__check", secrets: [] });
  assert.ok(first);
  const firstContent = readFileSync(first, "utf8");
  writeFileSync(join(jobDir, "claude.jsonl"), line({ type: "result", result: "zweiter Lauf" }));
  const second = keepProtocol({ jobDir, runsDir, base: "2026-12-11T11-00-00-000Z__a__b__7__build", secrets: [] });
  assert.ok(second);
  assert.notEqual(first, second);
  assert.equal(readFileSync(first, "utf8"), firstContent);
  assert.match(firstContent, /erster Lauf/);
  assert.match(readFileSync(second, "utf8"), /zweiter Lauf/);
  assert.equal(readdirSync(runsDir).length, 2);
});

test("Gleicher Name überschreibt keine vorhandene Kopie", () => {
  const { jobDir, runsDir } = setup(line({ result: "eins" }));
  const a = keepProtocol({ jobDir, runsDir, base: "gleich", secrets: [] });
  writeFileSync(join(jobDir, "claude.jsonl"), line({ result: "zwei" }));
  const b = keepProtocol({ jobDir, runsDir, base: "gleich", secrets: [] });
  assert.ok(a && b && a !== b);
  assert.match(readFileSync(a, "utf8"), /eins/);
  assert.match(readFileSync(b, "utf8"), /zwei/);
});

test("Protokollkopie hat Rechte höchstens 0600", () => {
  const old = process.umask(0);
  try {
    const { jobDir, runsDir } = setup(line({ result: "x" }));
    const file = keepProtocol({ jobDir, runsDir, base: "lauf", secrets: [] });
    assert.ok(file);
    assert.equal(statSync(file).mode & 0o777 & ~0o600, 0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { process.umask(old); }
});

test("Bekannte Zugangswerte (auch JSON-maskiert) und typische Token-Muster werden geschwärzt abgelegt", () => {
  const known = [
    "FAKE-gh-token-0123456789abcdef", // GitHub-Token
    "FAKE-claude-oauth-ABCDEFGHIJ", // Claude-Zugang
    "FAKE-openai-key-0000000000", // OpenAI-Schlüssel
    'FAKE-kaskade-"mit"\\Anführung\\', // Kaskadenzugang mit Zeichen, die JSON maskiert
  ];
  const patterns = [
    "ghp_FAKEFAKEFAKEFAKEFAKE1234567890",
    "gho_FAKEFAKEFAKEFAKEFAKE1234567890",
    "github_pat_FAKE_FAKEFAKEFAKEFAKE1234567890",
    "sk-ant-oat01-FAKEFAKEFAKE-1234567890",
    "sk-proj-FAKEFAKEFAKE1234567890",
  ];
  const text = [
    line({ type: "assistant", text: `Token ${known[0]} und ${known[1]}` }),
    line({ type: "tool_result", content: `OPENAI_API_KEY=${known[2]}` }),
    line({ type: "tool_result", content: `Zugang: ${known[3]}` }), // steht in der Datei JSON-maskiert
    line({ type: "tool_result", content: patterns.join(" ") }),
    `roh, nicht JSON: ${known[3]} \\u0046AKE-unbenutzt\n`,
  ].join("");
  const { jobDir, runsDir } = setup(text);
  const file = keepProtocol({ jobDir, runsDir, base: "lauf", secrets: known });
  assert.ok(file);
  const copy = readFileSync(file, "utf8");
  for (const v of [...known, JSON.stringify(known[3]).slice(1, -1), ...patterns]) assert.ok(!copy.includes(v), `Wert in der Kopie: ${v}`);
  for (const v of ["FAKE-gh-token", "FAKE-claude-oauth", "FAKE-openai-key", "FAKE-kaskade", "FAKEFAKEFAKE"]) assert.ok(!copy.includes(v), v);
  // Die Kopie bleibt eine lesbare JSON-Zeilen-Datei
  for (const l of copy.trim().split("\n").slice(0, 4)) JSON.parse(l);
  assert.match(copy, /Zugangsdaten entfernt/);
});

test("redactProtocol schwärzt auch \\u-maskierte Zugangswerte und ignoriert leere Werte", () => {
  const v = "FAKE-wert-ä-0123456789";
  const escaped = JSON.stringify(v).slice(1, -1).replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const out = redactProtocol(`a ${escaped} b ${v} c`, [v, "", "   "]);
  assert.ok(!out.includes("FAKE-wert"));
  assert.match(out, /^a .* b .* c$/);
});

test("Fehlt claude.jsonl, entsteht keine Kopie und kein Fehler", () => {
  const { jobDir, runsDir } = setup();
  assert.equal(keepProtocol({ jobDir, runsDir, base: "lauf", secrets: [] }), null);
});

test("Ein Symlink als claude.jsonl wird nicht verfolgt", () => {
  const { jobDir, runsDir } = setup();
  const outside = join(tmp(), "server-datei");
  writeFileSync(outside, "GEHEIME-SERVERDATEI");
  symlinkSync(outside, join(jobDir, "claude.jsonl"));
  assert.equal(keepProtocol({ jobDir, runsDir, base: "lauf", secrets: [] }), null);
});

test("Begrenzung nach Anzahl entfernt nur die ältesten Protokollkopien, keine Laufberichte und keine anderen Dateien", () => {
  const { jobDir, runsDir } = setup(line({ result: "neu" }));
  mkdirSync(runsDir, { recursive: true });
  const t0 = Date.now() / 1000 - 3600;
  const others = ["a.json", "notiz.txt", "x.jsonl", "fremd.claude.jsonl"];
  for (const [i, f] of others.entries()) { writeFileSync(join(runsDir, f), "{}"); utimesSync(join(runsDir, f), t0 - 1000 - i, t0 - 1000 - i); }
  for (let i = 1; i <= 3; i++) {
    const f = join(runsDir, `alt${i}.protokoll.jsonl`);
    writeFileSync(f, "{}");
    utimesSync(f, t0 + i, t0 + i);
  }
  const file = keepProtocol({ jobDir, runsDir, base: "neu", secrets: [], retention: { maxCount: 2, maxAgeDays: 365 } });
  assert.deepEqual(readdirSync(runsDir).sort(), [...others, "alt3.protokoll.jsonl", "neu.protokoll.jsonl"].sort());
  assert.ok(file?.endsWith("neu.protokoll.jsonl"));
});

test("Begrenzung nach Alter entfernt nur zu alte Protokollkopien, keine Laufberichte und keine anderen Dateien", () => {
  const { jobDir, runsDir } = setup(line({ result: "neu" }));
  mkdirSync(runsDir, { recursive: true });
  const day = 86400;
  const now = Date.now() / 1000;
  const old = now - 10 * day;
  for (const f of ["bericht.json", "alt.protokoll.jsonl", "liesmich.md"]) { writeFileSync(join(runsDir, f), "{}"); utimesSync(join(runsDir, f), old, old); }
  writeFileSync(join(runsDir, "jung.protokoll.jsonl"), "{}");
  utimesSync(join(runsDir, "jung.protokoll.jsonl"), now - 2 * day, now - 2 * day);
  mkdirSync(join(runsDir, "ordner.protokoll.jsonl"));
  keepProtocol({ jobDir, runsDir, base: "neu", secrets: [], retention: { maxCount: 100, maxAgeDays: 7 } });
  assert.deepEqual(readdirSync(runsDir).sort(),
    ["bericht.json", "jung.protokoll.jsonl", "liesmich.md", "neu.protokoll.jsonl", "ordner.protokoll.jsonl"]);
});

test("Ohne Config gilt eine endliche Vorgabe; ungültige Werte fallen auf die Vorgabe zurück", () => {
  assert.ok(Number.isFinite(DEFAULT_PROTOCOL_RETENTION.maxCount) && DEFAULT_PROTOCOL_RETENTION.maxCount > 0);
  assert.ok(Number.isFinite(DEFAULT_PROTOCOL_RETENTION.maxAgeDays) && DEFAULT_PROTOCOL_RETENTION.maxAgeDays > 0);
  assert.deepEqual(protocolRetention(undefined), DEFAULT_PROTOCOL_RETENTION);
  assert.deepEqual(protocolRetention({ maxCount: 5 }), { maxCount: 5, maxAgeDays: DEFAULT_PROTOCOL_RETENTION.maxAgeDays });
  assert.deepEqual(protocolRetention({ maxAgeDays: 3 }), { maxCount: DEFAULT_PROTOCOL_RETENTION.maxCount, maxAgeDays: 3 });
  assert.deepEqual(protocolRetention({ maxCount: 0, maxAgeDays: -1 } as any), DEFAULT_PROTOCOL_RETENTION);
  assert.deepEqual(protocolRetention({ maxCount: "5", maxAgeDays: Infinity } as any), DEFAULT_PROTOCOL_RETENTION);
});

test("Vorgabe greift auch ohne retention-Angabe: viele alte Kopien werden begrenzt", () => {
  const { jobDir, runsDir } = setup(line({ result: "neu" }));
  mkdirSync(runsDir, { recursive: true });
  const t = Date.now() / 1000 - 60;
  for (let i = 0; i < DEFAULT_PROTOCOL_RETENTION.maxCount + 5; i++) {
    const f = join(runsDir, `k${String(i).padStart(4, "0")}.protokoll.jsonl`);
    writeFileSync(f, "{}");
    utimesSync(f, t + i / 1000, t + i / 1000);
  }
  keepProtocol({ jobDir, runsDir, base: "neu", secrets: [] });
  assert.equal(readdirSync(runsDir).length, DEFAULT_PROTOCOL_RETENTION.maxCount);
});
