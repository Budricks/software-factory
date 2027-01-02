// Tests für die Aufbewahrung des Claude-Protokolls je Lauf (runner/protocol.ts). Nur erfundene Zugangswerte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepProtocol, protocolRetention, redactProtocol, DEFAULT_PROTOCOL_RETENTION, MASK } from "./protocol.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-protocol-"));
const setup = (content?: string) => {
  const jobDir = tmp();
  const runsDir = join(tmp(), "runs");
  if (content !== undefined) writeFileSync(join(jobDir, "claude.jsonl"), content);
  return { jobDir, runsDir };
};
const line = (o: object) => JSON.stringify(o) + "\n";

test("Patchfilter: Klassen und Quellzeilen über mehrere Dateien, Kontext, Löschungen und neue Blöcke", async () => {
  const { patchFindings } = await import("./patch-filter.ts");
  const patch = [
    "diff --git a/alt.md b/alt.md", "--- a/alt.md", "+++ b/alt.md",
    "@@ -30,2 +32,2 @@", " Kontext", "-token " + "Beschreibungstext", "+normal",
    "@@ -50 +52,2 @@", " maxTotalTokens: " + "20_000,", "+Format: " + "sk-" + "Beispieltext",
    "diff --git a/neu.md b/neu.md", "--- /dev/null", "+++ b/neu.md", "@@ -0,0 +1 @@",
    "+token " + "A".repeat(16), "\\ No newline at end of file",
  ].join("\n");
  assert.deepEqual(patchFindings(patch, []), [
    { file: "alt.md", line: 31, side: "old", pattern: "TOKEN" },
    { file: "alt.md", line: 52, pattern: "KEYED_VALUE" },
    { file: "alt.md", line: 53, pattern: "TOKEN_PATTERNS.openai" },
    { file: "neu.md", line: 1, pattern: "TOKEN" },
  ]);
  assert.deepEqual(patchFindings("+token " + "A".repeat(15), []), []);
});

// Jede zulässige Groß-/Kleinschreibung bekommt einen eigenen Testfall.
for (const prefix of ["r", "R", "u", "U", "b", "B", "f", "F", "t", "T",
  ...["br", "rb", "fr", "rf", "tr", "rt"].flatMap(([a, b]) =>
    [a + b, a.toUpperCase() + b, a + b.toUpperCase(), (a + b).toUpperCase()])]) {
  test(`Python-Präfix ${prefix}: Patch sperren, Literal im Protokoll vollständig maskieren`, async () => {
    const { buildPatchFilter } = await import("./patch-filter.ts");
    for (const quote of ["'", '"']) {
      const value = "synthetische Probe " + crypto.randomUUID();
      const source = `password = ${prefix}${quote}${value}${quote}`;
      const patch = "+++ b/modul.py\n@@ -0,0 +1 @@\n+" + source;
      const filter = buildPatchFilter("", []);
      assert.ok(filter.blocked(patch));
      assert.deepEqual(filter.findings, [{ attempt: 1, file: "modul.py", line: 1, pattern: "KEYED_VALUE" }]);
      const expected = source.replace(value, MASK);
      assert.equal(redactProtocol(source, []), expected);
      assert.equal(JSON.parse(redactProtocol(JSON.stringify({ source }), [])).source, expected);

      // Die Sonderbehandlung benannter Zugangsvariablen darf keinen Teil des Werts stehen lassen.
      const compact = `GH_TOKEN=${prefix}${quote}${value}${quote}`;
      for (const part of value.split(" ")) {
        assert.ok(!redactProtocol(compact, []).includes(part));
      }
    }
  });
}

test("Python-Präfix: Schlüsselname und Fundposition ändern die Maskierung nicht", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  for (const start of ["token = ", "    api_key = ", 'config = {"client_token": ']) {
    const source = start + 'r"' + value + '"' + (start.includes("{") ? "}" : "");
    assert.ok(buildPatchFilter("", []).blocked(source));
    assert.equal(redactProtocol(source, []), source.replace(value, MASK));
  }
});

test("Ein unvollständiges Literal in einem JSON-Protokollfeld lässt die übrigen Felder intakt", () => {
  for (const quote of ["", "'", '"']) {
    const source = JSON.stringify({ first: "GH_TOKEN=f" + quote, event: "Schritt beendet", last: quote });
    const record = JSON.parse(redactProtocol(source, []));
    assert.equal(record.event, "Schritt beendet");
    assert.equal(record.last, quote);
  }
});

test("Kompakte Zugangszuweisungen behalten den bisherigen Maskierungsumfang", async () => {
  const { redact } = await import("./main.ts");
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const source = "GH_TOKEN=r'" + first + "'+'" + second + "'";
  for (const masked of [redact(source), redactProtocol(source, [])]) {
    assert.ok(!masked.includes(first) && !masked.includes(second));
  }
});

test("Bestehende Treffer innerhalb eines harmlosen Python-Strings bleiben geschützt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const source = 'tokenMessage = r"Beispiel password=' + value + ' Ende"';
  assert.ok(!redactProtocol(source, []).includes(value));
  assert.ok(buildPatchFilter("", []).blocked(source));
});

test("Patchfilter: auch ein im Dateinamen wiederholter Treffer bleibt geheim", async () => {
  const { patchFindings, correctionHint } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  for (const n of [0, 50]) {
    const patch = "+++ b/" + value + ".md\n@@ -0,0 +1,51 @@\n" + ("+token " + "x".repeat(16) + "\n").repeat(n) + "+token " + value;
    const hits = patchFindings(patch, []);
    assert.ok(hits.length && !JSON.stringify(hits).includes(value));
    assert.ok(!correctionHint(hits).includes(value));
  }
});

test("Patchfilter: keine Werte aus Auftrag oder anderem Versuch in den Pfaden", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const [task, first, last] = Array.from({ length: 3 }, () => crypto.randomUUID());
  const diff = (file: string, value: string) => "+++ b/" + file + ".md\n@@ -0,0 +1 @@\n+token " + value;
  const filter = buildPatchFilter("token " + task, []);
  const hint = filter.correction(diff(task, first) + "\ndiff --git a/x b/x\n" + diff(last, first));
  assert.ok(hint && !hint.includes(task) && !hint.includes(first));
  assert.ok(filter.blocked(diff(first, last)));
  assert.equal(filter.findings.length, 3);
  for (const value of [task, first, last]) assert.ok(!JSON.stringify(filter.findings).includes(value));
});

test("Patchfilter: kein PEM-Inhalt oder Token ohne Satzpunkt als Dateiname", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID().replaceAll("-", "");
  const pem = "-----BEGIN " + "PRIVATE KEY-----\n+" + value + "\n+-----END " + "PRIVATE KEY-----";
  for (const body of [pem, "token " + value + "."]) {
    const filter = buildPatchFilter("Auftrag", []);
    const hint = filter.correction("+++ b/" + value + "\n@@ -0,0 +1,3 @@\n+" + body);
    assert.ok(hint && !hint.includes(value));
    assert.ok(!JSON.stringify(filter.findings).includes(value));
  }
});

test("Patchfilter: Zugangspfad eines Webhooks und sein Endteil bleiben verborgen", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const id = crypto.randomUUID(), path = ["TEST", "TEST", id].join("/");
  for (const route of ["services", "triggers", "workflows"]) for (const [file, suffix] of [[path, ""], [id, ""], [path, "/"], [id, "//"]]) {
    const filter = buildPatchFilter("Auftrag", []);
    const hint = filter.correction("+++ b/" + file + "\n@@ -0,0 +1 @@\n+https://hooks.slack.com/" + route + "/" + path + suffix);
    assert.ok(hint && !hint.includes(id) && !JSON.stringify(filter.findings).includes(id));
  }
});

test("Patchfilter: bloßes Entfernen des Schlüsselworts genügt nicht", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const header = "+++ b/info.md\n@@ -0,0 +1 @@\n+";
  const filter = buildPatchFilter("Auftrag", []);
  assert.ok(filter.correction(header + "token " + value));
  assert.ok(filter.blocked(header + value));
  assert.deepEqual(filter.findings[1], { attempt: 2, file: "info.md", line: 1, pattern: "TOKEN" });
});

for (const [name, before, after] of [
  ["Markdown", "**KEY=", "**."],
  ["Sternchen am Wert", "KEY=**", "**"],
  ["Backticks", "GH_TOKEN=" + "`", "`"],
  ["Anführungszeichen", 'KEY="', '"'],
  ["einfache Anführungszeichen", "KEY='", "'"],
  ["typografische Anführungszeichen", "KEY=„", "“"],
  ["Guillemets", "KEY=‹", "›"],
  ["Shell-Pipe", "KEY=", "|"],
  ["Shell-Umleitung", "GH_TOKEN=", ">>"],
  ["Shell-Verkettung", "GH_TOKEN=", "&&"],
  ["Shell-Semikolon", "KEY=", ";"],
  ["Pipe mit Befehl", "API_KEY=", "|cat"],
  ["Oder mit Befehl", "API_KEY=", "||true"],
  ["Und mit Befehl", "API_KEY=", "&&true"],
  ["Semikolon mit Befehl", "API_KEY=", ";true"],
  ["Ausgabe mit Ziel", "API_KEY=", ">out"],
  ["Eingabe mit Quelle", "API_KEY=", "<in"],
]) test(`Patchfilter: Randzeichen – ${name}`, async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const patch = (file: string, line: string) => "+++ b/" + file + "\n@@ -0,0 +1 @@\n+" + line;
  const filter = buildPatchFilter("Auftrag", []);
  const hint = filter.correction(patch(value, before + value + after));
  assert.ok(hint);
  assert.deepEqual({
    hint: hint.includes(value),
    report: JSON.stringify(filter.findings).includes(value),
    summary: filter.cleanField("Text " + value).includes(value),
    blocked: filter.blocked(patch("info.md", value)),
  }, { hint: false, report: false, summary: false, blocked: true });
  assert.equal(filter.findings.at(-1)!.file, "info.md");
});

test("Patchfilter: die breite Schwärzung schützt auch kurze Teile mit innerer Pipe", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  for (const word of ["gras", "blumenwiese"]) {
    const value = word + "|" + word;
    const text = "PASSWORD=" + value;
    assert.ok(!redactProtocol(text, []).includes(word));
    const filter = buildPatchFilter("Auftrag", []);
    const hint = filter.correction("+++ b/" + value + "\n@@ -0,0 +1,2 @@\n+" + text + "\n+KEY=" + "sommerregen");
    assert.ok(hint && !hint.includes(value));
    assert.ok(!JSON.stringify(filter.findings).includes(value));
    assert.ok(!filter.cleanField(value).includes(value));
    assert.ok(filter.blocked("+" + value));
  }
});

test("Patchfilter: ein Variablenbezug verdeckt keine Zuweisung hinter der Pipe", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = "sommerregen";
  for (const op of ["|", "||"]) {
    const filter = buildPatchFilter("Auftrag", []);
    const patch = "+API_KEY=" + "$NAME" + op + "API_KEY=" + value;
    assert.ok(!redactProtocol(patch, []).includes(value));
    assert.ok(filter.correction(patch));
    assert.ok(filter.blocked("+" + value));
  }
});

test("Patchfilter: auch die zweite Zuweisung hinter einer Pipe bleibt geschützt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  for (const name of ["API_KEY", "GH_TOKEN"]) for (const op of ["|", "||", "&&", ";", ">", "<"]) {
    const filter = buildPatchFilter("Auftrag", []);
    const key = name + "=";
    const first = "blumenwiese", second = "sommerregen";
    const hint = filter.correction("+++ b/" + second + "\n@@ -0,0 +1 @@\n+" + key + first + op + key + second);
    assert.ok(hint && !hint.includes(second));
    assert.ok(!JSON.stringify(filter.findings).includes(second));
    assert.ok(!filter.cleanField(second).includes(second));
    assert.ok(filter.blocked("+" + second));
  }
});

test("Patchfilter: dieselbe Zuweisung mit wechselnden Shell-Befehlen belegt nur eine Wertform", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const filter = buildPatchFilter("Auftrag", []);
  const value = "blumenwiese";
  const lines = Array.from({ length: 51 }, (_, i) => "+GH_TOKEN=" + value + ">datei" + i);
  assert.ok(filter.correction(lines.join("\n")));
  assert.ok(filter.blocked("+" + value));
});

test("Patchfilter: leere und zu kurze Präfixe vor Pipes sperren keinen bereinigten Patch", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const filter = buildPatchFilter("Auftrag", []);
  const lines = ["+GH_TOKEN=" + "|cat", "+KEY=" + "git|cat", "+KEY=" + "blumenwiese"];
  assert.ok(filter.correction(lines.join("\n")));
  assert.equal(filter.blocked("diff --git a/info b/info\n+ok"), false);
});

test("Patchfilter: nur der Operator nach dem Schlusszeichen beendet die Zuweisung", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const part = "blumenwiese";
  const value = part + " im sommer|cat";
  for (const [name, quote] of [["GH_TOKEN", "'"], ["API_KEY", '"']]) {
    const filter = buildPatchFilter("Auftrag", []);
    assert.ok(filter.correction("+" + name + "=" + quote + value + quote + "||true"));
    assert.equal(filter.blocked("+" + part), false);
    assert.ok(filter.blocked("+" + value));
  }
});

test("Patchfilter: innere Zeichen bleiben erhalten, reine Randzeichen sperren nicht jeden Patch", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const part = crypto.randomUUID();
  for (const value of [part + "|" + part, "*".repeat(8)]) {
    const filter = buildPatchFilter("Auftrag", []);
    const literal = value.includes("|") ? '"' + value + '"' : value;
    assert.ok(filter.correction("+KEY=" + literal));
    assert.equal(filter.blocked("+" + part), false);
    assert.ok(filter.blocked("+" + value));
  }
});

test("Patchfilter: sechs Zeichen bleiben auch mit eigenen Randzeichen geschützt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const part = crypto.randomUUID().slice(0, 5);
  for (const value of ["_" + part, part + "_", "*".repeat(6)]) {
    const filter = buildPatchFilter("Auftrag", []);
    const hint = filter.correction("+++ b/" + value + "\n@@ -0,0 +1 @@\n+**KEY=" + value + "**|");
    assert.ok(hint && !hint.includes(value));
    assert.ok(!JSON.stringify(filter.findings).includes(value));
    assert.ok(!filter.cleanField(value).includes(value));
    assert.ok(filter.blocked("+" + value));
  }
});

test("Patchfilter: Maskierungen dürfen nicht den Diffkopf sperren", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  for (const middle of [" ", "-", "--", "---", "git"]) {
    const filter = buildPatchFilter("Auftrag", []);
    const stars = "*".repeat(4);
    const value = stars + middle + stars;
    assert.ok(filter.correction('+KEY="' + value + '"'));
    assert.equal(filter.blocked("diff --git a/info b/info\n--- a/info\n+++ b/info\n@@ -0,0 +1 @@\n+ok"), false);
    assert.ok(filter.blocked("+" + value));
  }
  const filter = buildPatchFilter("Auftrag", []);
  const stars = "*".repeat(4);
  assert.ok(filter.correction("+GH_TOKEN=" + stars + "git" + stars));
  assert.equal(filter.blocked("diff --git a/info b/info\n@@ -0,0 +1 @@\n+ok"), false);
});

test("Patchfilter: reine Sonderzeichen bleiben auch ohne Satzpunkt gesperrt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const filter = buildPatchFilter("Auftrag", []);
  const value = "*".repeat(8);
  assert.ok(filter.correction("+KEY=" + value + "."));
  assert.ok(filter.blocked("+" + value));
});

test("Patchfilter: die Ausgabegrenze gilt nicht für die Sperre", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const header = "+++ b/info.md\n@@ -0,0 +1,51 @@\n";
  const filter = buildPatchFilter("Auftrag", []), last = crypto.randomUUID();
  assert.ok(filter.correction(header + ("+token " + "x".repeat(16) + "\n").repeat(50) + "+token " + last));
  assert.equal(filter.findings.length, 50);
  assert.ok(!filter.cleanField(last).includes(last));
  assert.ok(filter.blocked(header + "+" + last));
  const many = buildPatchFilter("Auftrag", []);
  const patch = header + Array.from({ length: 51 }, () => "+token " + crypto.randomUUID()).join("\n");
  assert.equal(many.correction(patch), undefined);
  assert.ok(many.blocked(patch));
  assert.equal(many.findings.length, 50);
});

test("Patchfilter: bereits maskierte Zuweisungen verdrängen keine echten Treffer", async () => {
  const { patchFindings } = await import("./patch-filter.ts");
  const prefix = "+++ b/info.md\n@@ -0,0 +1,51 @@\n" + ("+GH_TOKEN=" + "[entfernt]\n").repeat(50);
  assert.equal(redactProtocol(prefix, []), prefix);
  assert.deepEqual(patchFindings(prefix + "+token " + "x".repeat(16), []), [{ file: "info.md", line: 51, pattern: "TOKEN" }]);
});

test("Patchfilter: mehrzeilige Treffer und vertrauliche Pfade bleiben wertfrei", async () => {
  const { patchFindings } = await import("./patch-filter.ts");
  const secret = crypto.randomUUID();
  const patch = ["diff --git a/" + secret + " b/" + secret, "--- /dev/null", "+++ b/" + secret, "@@ -0,0 +1,3 @@",
    "+-----BEGIN " + "PRIVATE KEY-----", "+Text", "+-----END " + "PRIVATE KEY-----"].join("\n");
  const hits = patchFindings(patch, [secret]);
  assert.ok(hits.some(h => h.pattern === "KNOWN_SECRET"));
  assert.ok(hits.some(h => h.pattern === "TOKEN_PATTERNS.pem" && h.line === 1));
  assert.ok(!JSON.stringify(hits).includes(secret));
});

test("Patchfilter: gewöhnlicher Python-Sortierschlüssel und Doku-Beispiel lassen sich zusammen korrigieren", async () => {
  const example = "sk-" + "Beispieltext";
  const diff = (code: string, doc: string) => [
    "diff --git a/sort.py b/sort.py", "--- a/sort.py", "+++ b/sort.py",
    "@@ -7 +7,2 @@", " def order(names):", "+    return " + code,
    "diff --git a/info.md b/info.md", "--- /dev/null", "+++ b/info.md",
    "@@ -0,0 +1 @@", "+Format: " + doc, "",
  ].join("\n");
  const first = diff("sorted(names, key=" + "lambda name: name)", example);
  assert.notEqual(redactProtocol(first, []), first);
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const filter = buildPatchFilter("Auftrag", []);
  const hint = filter.correction(first);
  assert.ok(hint && !hint.includes("lambda") && !hint.includes(example));
  const expected = [
    { file: "sort.py", line: 8, pattern: "KEYED_VALUE" },
    { file: "info.md", line: 1, pattern: "TOKEN_PATTERNS.openai" },
  ];
  assert.deepEqual(JSON.parse(hint.split("\n").at(-1)!), expected);
  assert.equal(filter.blocked(diff("sorted(names)", "<PLATZHALTER>")), false);
  assert.deepEqual(filter.findings, expected.map(hit => ({ attempt: 1, ...hit })));
});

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

// ---------- Schwärzung: 21 Formate (#85) ----------
// Alle Werte sind erfunden (FAKE/EXAMPLE). Anbieterformate werden zur Laufzeit zusammengesetzt, damit kein Scanner
// (z. B. GitHub-Push-Protection) sie im Quelltext für echte Zugangsdaten hält.
const j = (...parts: string[]) => parts.join("");

type Format = { name: string; secret: string; text: string; secrets?: string[]; keep?: string[] };
const fmt = (name: string, secret: string, text: (s: string) => string, extra: Partial<Format> = {}): Format =>
  ({ name, secret, text: text(secret), ...extra });

const KNOWN = "FAKE-EXAMPLE-bekannt-0123456789";
const FORMATS: Format[] = [
  // bisher abgedeckt (7)
  fmt("Anthropic-Schlüssel", j("sk-", "ant-oat01-FAKE-EXAMPLE-0123456789"), (s) => `Schlüssel ${s} im Text`),
  fmt("GitHub-Token klassisch", j("gh", "p_FAKEEXAMPLE0123456789abcdefABCDEF"), (s) => `token=${s}`),
  fmt("GitHub-Token fein granular", j("github", "_pat_11FAKEEXAMPLE0123456789_abcdefghijABCDEF"), (s) => `push mit ${s}`),
  fmt("OpenAI-Schlüssel", j("sk-", "proj-FAKEEXAMPLE0123456789abcdef"), (s) => `Incorrect API key provided: ${s}.`),
  fmt("Bearer-Header", "FAKE.EXAMPLE-bearer-0123456789abcdef", (s) => `Authorization: Bearer ${s}`),
  fmt("GH_TOKEN=Wert", "FAKE-EXAMPLE-ghtoken-0123", (s) => `env GH_TOKEN=${s} gh pr list`),
  fmt("bekannter Wert ohne Muster", KNOWN, (s) => `Ausgabe: ${s} Ende`, { secrets: [KNOWN] }),
  // bisher durchgerutscht (14)
  fmt("Datenbank-URL mit Passwort", "FAKE-EXAMPLE-pw-0123", (s) => `DATABASE_URL=postgres://app:${s}@db.example.com:5432/app`,
    { keep: ["postgres://app:", "@db.example.com:5432/app"] }),
  fmt("PASSWORD=Wert", "FAKEEXAMPLEpw0123", (s) => `export PASSWORD=${s}`, { keep: ["PASSWORD="] }),
  fmt("JWT", j("eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFLUVYQU1QTEUifQ.FAKEEXAMPLEsignature0123"), (s) => `jwt ${s} fertig`),
  fmt("Stripe sk_live_", j("sk", "_live_", "FAKEEXAMPLE0123456789abcd"), (s) => `stripe ${s}`),
  fmt("Stripe rk_live_", j("rk", "_live_", "FAKEEXAMPLE0123456789abcd"), (s) => `restricted ${s}`),
  fmt("AWS-Zugangsschlüssel", j("AK", "IA", "FAKEEXAMPLE01234"), (s) => `aws_access_key_id ${s}`),
  fmt("AWS aws_secret_access_key", "FAKE/EXAMPLE+secret0123456789abcdefghij", (s) => `aws_secret_access_key = ${s}`,
    { keep: ["aws_secret_access_key = "] }),
  fmt("Slack-Token", j("xo", "xb-", "0000-FAKE-EXAMPLE-token"), (s) => `slack ${s}`),
  fmt("Slack-Webhook-URL", "TFAKE0000/BFAKE0000/FAKEEXAMPLE0123456789ab", (s) => `curl ${j("https://hooks.", "slack.com/services/")}${s}`),
  fmt("Google-API-Schlüssel", j("AI", "za", "FAKE-EXAMPLE_0123456789abcdefghijkl"), (s) => `key ${s}`),
  fmt("privater Schlüssel (PEM)", "FAKEEXAMPLEpemBODY0123456789",
    (s) => j("-----BEGIN ", "RSA PRIVATE KEY-----\n", s, "\nFAKEEXAMPLEzweiteZeile\n-----END RSA PRIVATE KEY-----")),
  fmt("GH_TOKEN als JSON-Feld", "FAKE-EXAMPLE-json-0123", (s) => `{"GH_TOKEN": "${s}"}`, { keep: ['"GH_TOKEN": "'] }),
  fmt("GH_TOKEN mit Doppelpunkt", "FAKE-EXAMPLE-colon-0123", (s) => `GH_TOKEN: ${s}`, { keep: ["GH_TOKEN: "] }),
  fmt("client_secret als JSON-Feld", "FAKE-EXAMPLE-client-0123", (s) => `{"client_secret":"${s}","id":"app"}`, { keep: ['"id":"app"'] }),
];

test("Die Schwärzungsprobe umfasst 21 Formate", () => assert.equal(FORMATS.length, 21));

for (const f of FORMATS) {
  test(`Schwärzung ${f.name}: roh und als Teil einer JSON-Protokollzeile`, () => {
    const raw = redactProtocol(f.text, f.secrets ?? []);
    assert.ok(!raw.includes(f.secret), `roh: ${raw}`);
    assert.match(raw, /Zugangsdaten entfernt|\[entfernt\]/);
    for (const k of f.keep ?? []) assert.ok(raw.includes(k), `lesbar bleiben soll ${k}: ${raw}`);
    const jsonLine = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: f.text }] } });
    const out = redactProtocol(jsonLine, f.secrets ?? []);
    assert.ok(!out.includes(f.secret) && !out.includes(JSON.stringify(f.secret).slice(1, -1)), `JSON: ${out}`);
    const parsed = JSON.parse(out);
    assert.ok(!parsed.message.content[0].content.includes(f.secret));
  });
}

// Echte Ergebniszeile mit Verbrauchszahlen hinter Schlüsseln mit „token“/„key“ (Review-Befund C1): Zahlen bleiben stehen.
const USAGE_LINE = {
  type: "result", subtype: "success", total_cost_usd: 12.3456,
  usage: { input_tokens: 4096000, cache_read_input_tokens: 1234567, cache_creation_input_tokens: 7654321, output_tokens: 654321 },
  modelUsage: { "claude-opus-4-5": { inputTokens: 1000000, outputTokens: 654321, cacheReadInputTokens: 9876543,
    cacheCreationInputTokens: 7654321, costUSD: 12.3456 } },
  request: { max_tokens: 4096000, apiKeySource: "none", tokenized: true, keyFrame: null, passed: false, budget_tokens: -1.5e7 },
};

test("Schwärzungsprobe: alle 21 Formate in einer Protokolldatei vollständig geschwärzt, jede Zeile gültiges JSON, Rechte 0600", () => {
  const text = [...FORMATS.map((f, i) => line({ type: i % 2 ? "assistant" : "user", content: f.text })), line(USAGE_LINE)].join("");
  const { jobDir, runsDir } = setup(text);
  const file = keepProtocol({ jobDir, runsDir, base: "probe", secrets: [KNOWN] });
  assert.ok(file);
  const copy = readFileSync(file, "utf8");
  for (const f of FORMATS) assert.ok(!copy.includes(f.secret) && !copy.includes(JSON.stringify(f.secret).slice(1, -1)), f.name);
  assert.ok(!copy.includes("FAKEEXAMPLE0123") && !copy.includes("EXAMPLE-"), copy);
  const lines = copy.trimEnd().split("\n");
  assert.equal(lines.length, 22);
  for (const l of lines) JSON.parse(l);
  assert.deepEqual(JSON.parse(lines[21]), USAGE_LINE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("Harmlose Inhalte werden nicht geschwärzt: Code, Pfade, Commit-SHAs, URLs ohne Passwort, package.json, Schlüsselnamen ohne Wert", () => {
  const harmless = [
    "const token = getToken();",
    "const apiKey = config.apiKey;",
    "function check(token: string, apiKey: ApiKey) {}",
    "export const KEY_FIELDS = [\"name\", \"id\"];",
    "<input id=\"passwordInput\" type=\"password\" />",
    "passwordInput.focus(); bypassCache = true;",
    "runner/protocol.ts:59 und /work/repo/runner/token-store.ts sowie ~/.config/gh/hosts.yml",
    "commit 0123456789abcdef0123456789abcdef01234567",
    "git checkout 89abcdef0123456789abcdef0123456789abcdef",
    "https://example.com/docs/token?page=2 und https://user@example.com/repo.git und git@github.com:org/repo.git",
    "http://localhost:3000/api/keys",
    JSON.stringify({ name: "demo", version: "1.0.0", keywords: ["token", "key"], scripts: { "token:check": "node scripts/token.ts" },
      dependencies: { "js-tokens": "^4.0.0", keygrip: "~1.1.0", "@types/keyv": "4.2.0" } }, null, 2),
    "GH_TOKEN= PASSWORD=\n\"password\": \"\"\napiKey:\nsecret: null",
    "GH_TOKEN=$GH_TOKEN OPENAI_API_KEY=${OPENAI_API_KEY}",
    "tokenUrl: https://auth.example.com/oauth/token",
    JSON.stringify(USAGE_LINE),
    JSON.stringify({ content: JSON.stringify(USAGE_LINE) }),
    "max_tokens: 4096000\nmax_tokens=4096000\noutput_tokens = 654321, cacheReadInputTokens: 9876543;",
    "keepAlive: true\nprimary_key: false\ntoken: null\nsort_key: -12345678",
  ];
  for (const h of harmless) {
    assert.equal(redactProtocol(h, []), h);
    const l = JSON.stringify({ content: h });
    assert.equal(redactProtocol(l, []), l);
  }
});

test("Zahlwerte hinter Passwort-, Secret- und Credential-Namen ohne Anführungszeichen am Schlüssel werden geschwärzt", () => {
  for (const s of ["PASSWORD=12345678", "db_pass: 98765432", "CLIENT_SECRET=424242424242", "credential = 77665544"]) {
    const out = redactProtocol(s, []);
    assert.ok(!/\d{6}/.test(out), out);
    const l = JSON.stringify({ content: s });
    const outLine = redactProtocol(l, []);
    assert.ok(!/\d{6}/.test(outLine), outLine);
    JSON.parse(outLine);
  }
});

// ---------- Laufzeit: Muster ohne quadratisches Backtracking (Review) ----------
test("Schwärzung bleibt linear: 1 MB lange Läufe ohne Trenner bzw. viele BEGIN ohne END dauern unter 1 s", () => {
  const MB = 1_000_000;
  const begin = j("-----BEGIN ", "RSA PRIVATE KEY-----");
  const inputs = {
    tokenLauf: "token".repeat(MB / 5),
    keyLauf: `"${"apikey".repeat(MB / 6)}`,
    passLauf: "x".repeat(MB / 2) + "password" + "y".repeat(MB / 2),
    pemOhneEnd: `${begin} -`.repeat(MB / (begin.length + 2)),
    pemKopf: j("-----BEGIN ", "A".repeat(MB)),
    backslash: begin + "\\".repeat(MB),
  };
  for (const [name, text] of Object.entries(inputs)) {
    const t0 = performance.now();
    redactProtocol(text, []);
    redactProtocol(JSON.stringify({ content: text }), []);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `${name}: ${Math.round(ms)} ms`);
  }
});

// ---------- Weitere Varianten der #85-Muster (Review): je Variante ein Test, nur erfundene Werte ----------
const VARIANTS: Format[] = [
  fmt("Stripe sk_test_", j("sk", "_test_", "FAKEEXAMPLE0123456789abcd"), (s) => `stripe test ${s}`),
  fmt("Stripe rk_test_", j("rk", "_test_", "FAKEEXAMPLE0123456789abcd"), (s) => `restricted test ${s}`),
  fmt("AWS temporäre Schlüssel-ID ASIA", j("AS", "IA", "FAKEEXAMPLE56789"), (s) => `aws_access_key_id ${s}`),
  ...["a", "p", "r", "s"].map((t) => fmt(`Slack-Token xox${t}-`, j("xo", "x", t, "-0000-FAKE-EXAMPLE-token"), (s) => `slack ${s}`)),
  fmt("GH_TOKEN als maskiertes JSON-Feld in einer Protokollzeile", "FAKE-EXAMPLE-maskiert-0123",
    (s) => JSON.stringify({ GH_TOKEN: s, repo: "app" }), { keep: ['"repo":"app"'] }),
];

for (const f of VARIANTS) {
  test(`Schwärzung (Variante) ${f.name}: roh und als Teil einer JSON-Protokollzeile`, () => {
    const raw = redactProtocol(f.text, []);
    assert.ok(!raw.includes(f.secret), `roh: ${raw}`);
    for (const k of f.keep ?? []) assert.ok(raw.includes(k), `lesbar bleiben soll ${k}: ${raw}`);
    // In der Protokollzeile steht der Text JSON-maskiert, beim JSON-Feld also \"GH_TOKEN\":\"…\"
    const jsonLine = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: f.text }] } });
    const out = redactProtocol(jsonLine, []);
    assert.ok(!out.includes(f.secret), `JSON: ${out}`);
    assert.match(out, /Zugangsdaten entfernt/);
    assert.ok(!JSON.parse(out).message.content[0].content.includes(f.secret));
  });
}

test("Maskierte JSON-Form mit Leerzeichen \\\"GH_TOKEN\\\": \\\"…\\\" in einer Protokollzeile wird geschwärzt, die Zeile bleibt gültig", () => {
  const secret = "FAKE-EXAMPLE-escaped-0123";
  const lineText = JSON.stringify({ type: "user", content: `{"GH_TOKEN": "${secret}", "user": "bot"}` });
  assert.ok(lineText.includes(String.raw`\"GH_TOKEN\": \"`));
  const out = redactProtocol(lineText, []);
  assert.ok(!out.includes(secret), out);
  assert.equal(JSON.parse(out).content, `{"GH_TOKEN": "[Zugangsdaten entfernt]", "user": "bot"}`);
});

// ---------- Abnahme Runde 1: URL ohne Benutzer, Werte mit Leerzeichen in Anführungszeichen ----------
const QUOTED_AND_USERLESS: Format[] = [
  fmt("Redis-URL ohne Benutzer", "FAKEredisPw99", (s) => `REDIS_URL=redis://:${s}@cache:6379`, { keep: ["redis://:", "@cache:6379"] }),
  fmt("Postgres-URL ohne Benutzer", "FAKEpgPw12345", (s) => `psql postgres://:${s}@h/db`, { keep: ["postgres://:", "@h/db"] }),
  fmt("PASSWORD=\"…\" mit Leerzeichen", "my FAKE secret phrase", (s) => `PASSWORD="${s}"`, { keep: ['PASSWORD="'] }),
  fmt("export DB_PASSWORD='…' mit Leerzeichen", "Fake Pw 123", (s) => `export DB_PASSWORD='${s}'`, { keep: ["DB_PASSWORD='"] }),
  fmt("db_secret: \"…\" mit Tab und Leerzeichen", "FAKE\tsecret value", (s) => `db_secret: "${s}"`, { keep: ['db_secret: "'] }),
  fmt("JSON-Feld mit Leerzeichen im Wert", "FAKE example phrase", (s) => `{"apiKey": "${s}", "id": "app"}`, { keep: ['"id": "app"'] }),
];

for (const f of QUOTED_AND_USERLESS) {
  test(`Schwärzung (Abnahme) ${f.name}: roh und als Teil einer JSON-Protokollzeile`, () => {
    const raw = redactProtocol(f.text, []);
    assert.ok(!raw.includes(f.secret) && !/FAKE|Pw\b|phrase/.test(raw), `roh: ${raw}`);
    assert.match(raw, /Zugangsdaten entfernt/);
    for (const k of f.keep ?? []) assert.ok(raw.includes(k), `lesbar bleiben soll ${k}: ${raw}`);
    const jsonLine = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: f.text }] } });
    const out = redactProtocol(jsonLine, []);
    const content = JSON.parse(out).message.content[0].content;
    assert.ok(!content.includes(f.secret) && !/FAKE|phrase/.test(content), `JSON: ${out}`);
  });
}

test("Werte in Anführungszeichen enden am Zeilenende: kein Schwärzen über Zeilen hinweg, lange Läufe ohne Schlussanführung bleiben linear", () => {
  const text = 'PASSWORD="offen\nnaechste Zeile bleibt lesbar"';
  assert.ok(redactProtocol(text, []).includes("naechste Zeile bleibt lesbar"));
  for (const long of [`token: "${"a b ".repeat(250_000)}`, `token: "x `.repeat(100_000), `${"tokentoken".repeat(12)}: "${"a".repeat(1_000_000)}`]) {
    const t0 = performance.now();
    redactProtocol(long, []);
    redactProtocol(JSON.stringify({ content: long }), []);
    assert.ok(performance.now() - t0 < 1000);
  }
});

test("Werte mit Leerzeichen: Quelltext und Hinweistexte bleiben stehen, kein Schwärzen über zwei Zeichenketten hinweg", () => {
  const harmless = [
    'console.log("token: ", value, "more text here")',
    "x='token: ' + y + ' end of text'",
    'const tokenMessage = "Please enter your token";',
    'passwordHint: "Mindestens acht Zeichen"',
    'keyboard: "German layout"',
    '"keyId": "my key id"',
    'password: "  /etc/passwd "',
  ];
  for (const h of harmless) {
    assert.equal(redactProtocol(h, []), h);
    const l = JSON.stringify({ content: h });
    assert.equal(redactProtocol(l, []), l);
  }
});

test("URL-Muster bleibt linear: langer Lauf aus Schema-Zeichen ohne :// dauert unter 1 s", () => {
  const text = "a-".repeat(200_000);
  const t0 = performance.now();
  redactProtocol(text, []);
  redactProtocol(JSON.stringify({ content: text }), []);
  assert.ok(performance.now() - t0 < 1000, `${Math.round(performance.now() - t0)} ms`);
});

function issue208Diff(header: string, ...rows: string[]) {
  return ["diff --git a/modul.py b/modul.py", "--- a/modul.py", "+++ b/modul.py", header, ...rows, ""].join("\n");
}

test("#208 reine Löschung wie #567 braucht weder Korrektur noch Sperre", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const patch = issue208Diff("@@ -19,2 +19 @@", '-    password = "' + value + '"', " bleibt");
  const filter = buildPatchFilter("", []);
  assert.ok(!filter.correction(patch));
  assert.equal(filter.blocked(patch), false);
  assert.deepEqual(filter.findings, []);
  assert.equal(filter.cleanField(value), MASK);
});

test("#208 Hinzufügung, Änderung, identische Neuzeile und Kontext bleiben gesperrt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID(), row = '    password = "' + value + '"';
  for (const patch of [
    issue208Diff("@@ -0,0 +19 @@", "+" + row),
    issue208Diff("@@ -19 +19 @@", "-alt", "+" + row),
    issue208Diff("@@ -19 +19 @@", "-" + row, "+" + row),
    issue208Diff("@@ -19,2 +19 @@", " " + row, "-alt"),
  ]) {
    const filter = buildPatchFilter("", []);
    assert.ok(filter.correction(patch));
    assert.ok(filter.blocked(patch));
    assert.ok(!JSON.stringify(filter.findings).includes(value));
    assert.ok(filter.findings.every(h => h.file === "modul.py" && h.line === 19 && h.side === undefined));
  }
});

test("#208 Minus außerhalb eines vollständigen Hunks und gemischter mehrzeiliger Treffer bleiben gesperrt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID(), row = '-    password = "' + value + '"';
  const mixed = issue208Diff("@@ -1 +1,2 @@", "------BEGIN " + "PRIVATE KEY-----", "+" + value, "+-----END " + "PRIVATE KEY-----");
  for (const patch of [row, issue208Diff("@@ -19,2 +18,0 @@", row), mixed]) {
    assert.ok(buildPatchFilter("", []).blocked(patch));
  }
});

test("#208 viele reine Löschungen lassen den Status lesbar und verbergen gelöschte Werte", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const values = Array.from({ length: 52 }, () => crypto.randomUUID());
  const patch = issue208Diff("@@ -1,52 +0,0 @@", ...values.map(v => '-    password = "' + v + '"'));
  const filter = buildPatchFilter("", []);
  assert.equal(filter.correction(patch), undefined);
  assert.equal(filter.blocked(patch), false);
  assert.equal(filter.cleanField("built"), "built");
  assert.equal(filter.cleanField(values.at(-1)!), MASK);
});

test("#208 ausgeschriebener alter Wert auf der neuen Seite ist keine reine Löschung", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const patch = issue208Diff("@@ -3 +9 @@", '-    password = "' + value + '"', "+Text " + value);
  const filter = buildPatchFilter("", []);
  assert.ok(filter.blocked(patch));
  assert.deepEqual(filter.findings, [{ attempt: 1, file: "modul.py", line: 9, pattern: "KEYED_VALUE" }]);
});

test("#208 hinter der Meldegrenze bleiben Sonderzeichen wörtlich geschützt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const values = Array.from({ length: 1200 }, () => crypto.randomUUID() + ".[x]+");
  const removed = values.map(v => '-    password = "' + v + '"');
  const filter = buildPatchFilter("", []);
  const clean = issue208Diff("@@ -1,1200 +1 @@", ...removed, "+harmlos");
  assert.equal(filter.correction(clean), undefined);
  assert.equal(filter.blocked(clean), false);
  assert.equal(filter.cleanField(values.at(-1)!), MASK);
  assert.ok(filter.blocked(issue208Diff("@@ -1,1200 +1 @@", ...removed, "+Text " + values.at(-1))));
});

test("Runde 1: neuer Python-Literalverbund enthält den gelöschten Wert", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const patch = issue208Diff("@@ -1 +1 @@", '-password = "' + value + '"',
    '+label = "' + value.slice(0, 17) + '" "' + value.slice(17) + '"');
  const filter = buildPatchFilter("", []);
  assert.ok(filter.correction(patch));
  assert.ok(filter.blocked(patch));
  assert.ok(!JSON.stringify(filter.findings).includes(value.slice(0, 17)));
});

test("Runde 1: Rename und Copy ohne Zielinhalt bleiben gesperrt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  for (const op of ["rename", "copy"]) {
    const patch = ["diff --git a/alt b/neu", "similarity index 100%", op + " from alt", op + " to neu", ""].join("\n");
    assert.ok(buildPatchFilter("", [crypto.randomUUID()]).blocked(patch));
  }
});

test("Literalverbund bleibt bei öffnender Klammer außerhalb des sichtbaren Hunks geschützt", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const patch = issue208Diff("@@ -12,2 +12,3 @@", '-    password = "' + value + '"',
    '+    "' + value.slice(0, 17) + '"', '+    "' + value.slice(17) + '"', "     # weiterer Kontext");
  assert.ok(buildPatchFilter("", []).blocked(patch));
});

for (const kind of ["Shebang", "Addition"] as const) {
  test("#213 gelöschter Wert bleibt gesperrt: " + kind, async () => {
    const { buildPatchFilter } = await import("./patch-filter.ts");
    const value = crypto.randomUUID();
    const path = kind === "Shebang" ? "bin/werkzeug" : "modul.py";
    const op = kind === "Addition" ? " + " : " ";
    const patch = ["diff --git a/" + path + " b/" + path, "--- a/" + path, "+++ b/" + path,
      "@@ -1,2 +1,2 @@", " #!/usr/bin/env python3", '-password = "' + value + '"',
      '+anzeige = "' + value.slice(0, 17) + '"' + op + '"' + value.slice(17) + '"', ""].join("\n");
    const filter = buildPatchFilter("", []);
    const hint = filter.correction(patch);
    assert.ok(hint);
    assert.ok(filter.blocked(patch));
    assert.deepEqual(filter.findings.map(h => [h.file, h.line]), [[path, 2], [path, 2]]);
    assert.ok(!hint.includes(value.slice(0, 17)) && !hint.includes(value.slice(17)));
  });
}

test("#213 geklammerte Konstantenaddition im späteren Hunk eines endungslosen Skripts", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const patch = issue208Diff("@@ -12 +12 @@", '-password = "' + value + '"',
    '+anzeige = ("' + value.slice(0, 12) + '" + ("' + value.slice(12, 24) + '" + "' + value.slice(24) + '"))')
    .replaceAll("modul.py", "werkzeug");
  assert.ok(buildPatchFilter("", []).blocked(patch));
  const clean = patch.replace(' + "' + value.slice(24) + '"', ' + "harmlos"');
  assert.equal(buildPatchFilter("", []).blocked(clean), false);
});

test("#213 harmlose Addition in einem Hunk ab else bleibt zulässig", async () => {
  const { buildPatchFilter } = await import("./patch-filter.ts");
  const value = crypto.randomUUID();
  const patch = issue208Diff("@@ -18,2 +18,2 @@", " else:", '-    password = "' + value + '"',
    '+    beschreibung = "Werk" + "statt"');
  const filter = buildPatchFilter("", []);
  assert.equal(filter.correction(patch), undefined);
  assert.equal(filter.blocked(patch), false);
});
