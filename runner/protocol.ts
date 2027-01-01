// Aufbewahrung des Claude-Protokolls (claude.jsonl) je Lauf in data/runs, neben dem Laufbericht.
// data/runs wird in den Verbesserungs-Lauf lesend eingebunden: Die Kopie ist deshalb geschwärzt, hat die Rechte 0600
// und ist begrenzt (Anzahl und Alter). Entfernt werden nur ältere Protokollkopien, nie Laufberichte oder andere Dateien.

import { closeSync, constants, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { readJobFile } from "./jobfile.ts";

/** Endung der Protokollkopien. Nur Dateien mit dieser Endung räumt die Begrenzung weg. */
export const PROTOCOL_SUFFIX = ".protokoll.jsonl";
/** Größere Protokolle werden nur mit ihrem Ende aufbewahrt (ab der ersten vollständigen Zeile). */
export const PROTOCOL_MAX_BYTES = 50_000_000;

export type ProtocolRetention = { maxCount: number; maxAgeDays: number };
/** Vorgabe ohne Config-Schlüssel `protocolRetention`: höchstens 200 Kopien, höchstens 30 Tage alt. */
export const DEFAULT_PROTOCOL_RETENTION: ProtocolRetention = { maxCount: 200, maxAgeDays: 30 };

/** Positive, endliche Zahl (gemeinsame Prüfung für Config-Werte wie Aufbewahrung und Kostengrenze). */
export const isPositiveNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Begrenzung aus der Config; fehlende oder ungültige Werte (keine positive Zahl) gelten mit der Vorgabe. */
export function protocolRetention(cfg?: { maxCount?: number; maxAgeDays?: number }): ProtocolRetention {
  return {
    maxCount: isPositiveNumber(cfg?.maxCount) && cfg.maxCount >= 1 ? Math.floor(cfg.maxCount) : DEFAULT_PROTOCOL_RETENTION.maxCount,
    maxAgeDays: isPositiveNumber(cfg?.maxAgeDays) ? cfg.maxAgeDays : DEFAULT_PROTOCOL_RETENTION.maxAgeDays,
  };
}

/** Platzhalter für geschwärzte Zugangsdaten (Protokollkopien und öffentliche Texte, siehe `redact` in main.ts). */
export const MASK = "[Zugangsdaten entfernt]";

/** Gemeinsame Token-Muster der Schwärzung (Protokollkopien und `redact` in main.ts). Ersatz jeweils durch MASK. */
export const TOKEN_PATTERNS = {
  /** Anthropic-Schlüssel und -Token */
  anthropic: /sk-ant-[A-Za-z0-9_-]+/g,
  /** GitHub-Token (klassisch und fein granular) */
  github: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /** OpenAI-Schlüssel (sk-…, sk-proj-…, sk-svcacct-…) */
  openai: /\bsk-[A-Za-z0-9_-]{8,}/g,
  /** Stripe: geheime und eingeschränkte Schlüssel (sk_live_, sk_test_, rk_live_, rk_test_) */
  stripe: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /** AWS-Zugangsschlüssel-ID (dauerhaft AKIA…, temporär ASIA…) */
  awsKeyId: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /** Slack-Token (xoxa-, xoxb-, xoxp-, xoxr-, xoxs-) */
  slack: /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /** Slack-Webhook-URL (der Pfad ist der Zugang) */
  slackWebhook: /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_\/-]+/g,
  /** Google-API-Schlüssel */
  google: /\bAIza[0-9A-Za-z_-]{35}/g,
  /** JWT: drei base64url-Teile, der erste beginnt mit eyJ (Kopf `{"…`) */
  jwt: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g,
  /**
   * Privater Schlüssel im PEM-Format, auch mit \n-Maskierung (JSON, auch mehrfach): Kopfzeile, Inhalt (Base64, Leerraum, Kopffelder
   * wie `Proc-Type: 4,ENCRYPTED`; kein „--“) und END-Zeile, falls vorhanden. Die Teile sind zeichenweise eindeutig und begrenzt,
   * damit lange Eingaben (viele BEGIN ohne END) kein quadratisches Backtracking auslösen.
   */
  pem: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:\\{1,8}[nrt]|[A-Za-z0-9+\/=\s:,]|-(?!-))*(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----)?/g,
} as const;

/**
 * Passwortteil einer URL (`scheme://user:passwort@host`, auch ohne Benutzer: `redis://:passwort@host`); Benutzer und Host bleiben
 * lesbar. Das Schema ist auf 32 Zeichen begrenzt: Ohne Grenze kostete ein langer Lauf wie `a-a-a-…` quadratisch viel Backtracking.
 */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:\/@"'\\]*:)[^\s\/@"'\\]+(?=@)/gi;

// Vor einem zitierten Folgewert muss der Schlüssel für den nächsten Treffer stehen
// bleiben. Sonst kann die breite Schwärzung z. B. beide Seiten einer Pipe erfassen.
const nextKey = String.raw`[|&;<>][|&]?(?:\\?["'])?[A-Za-z0-9_.-]+(?:\\?["'])?[ \t]*[:=][ \t]*`;
const quotedAssignmentAhead = String.raw`${nextKey}\\?["']`;

/**
 * Werte hinter Schlüsselnamen mit PASS, SECRET, TOKEN, KEY oder CREDENTIAL (Groß-/Kleinschreibung egal):
 * `NAME=Wert`, `NAME: Wert`, `"NAME": "Wert"`, auch JSON-maskiert (`\"NAME\": \"Wert\"`).
 * Zwischen Schlüssel, Trenner und Wert nur Leerzeichen/Tab, kein Zeilenumbruch. Werte in Anführungszeichen dürfen Leerzeichen und Tabs
 * enthalten (`PASSWORD="my secret phrase"`, in JSON-Zeilen auch `\\t`), enden aber spätestens am Zeilenende
 * bzw. am passenden Anführungszeichen oder Backslash. Gegen Fehltreffer im Quelltext beginnt und endet ein
 * solcher Wert ohne Leerraum, beginnt nicht mit `,` `+` `)` und hinter dem schließenden Anführungszeichen folgt Leerraum, Satzzeichen
 * oder das Ende (sonst träfe `"token: ", value, "…"` die Strecke zwischen zwei Zeichenketten); siehe auch `SPACED_VALUE_KEY`.
 * Vor und nach dem Stichwort höchstens 64 Zeichen Schlüsselname: Ohne Grenze kostete ein langer Lauf ohne Trenner (`tokentoken…`) quadratisch viel Backtracking.
 * Gruppen: 1 Schlüssel samt Trenner, 2 Anführungszeichen des Schlüssels, 3 Anführungszeichen des Werts,
 * 4 Wert in Anführungszeichen, 5 ursprünglicher unzitierter Treffer, 6 dessen einzeln zu schützender Teil.
 */
function keyedValuePattern(pipe: "" | "|", mixed?: "raw" | "json") {
  const key = String.raw`((?<![A-Za-z0-9_.-])(\\?["']?)[A-Za-z0-9_.-]{0,64}(?:pass|secret|token|key|credential)[A-Za-z0-9_.-]{0,64}\2[ \t]*[:=][ \t]*)`;
  const content = (end: string) => {
    const compact = String.raw`[^\s${end}\\]{6,}(?=\3)`;
    const spaced = String.raw`[^\s${end}\\,+)](?:[^${end}\\\r\n]|\\t){4,}[^\s${end}\\](?=\3(?:[\s,;|&<>)}\]"\\]|$))`;
    return compact + "|" + spaced;
  };
  // Erst die bisherigen Treffer sichern. Sonst kann ein harmloser Hinweis
  // wie tokenMessage="… API_KEY='…'" eine innere Zuweisung verbrauchen.
  if (mixed) {
    const single = mixed === "json"
      ? String.raw`(?:[^\s'"\\,+)]|\\")(?:[^'"\\\r\n]|\\[t"]){4,}(?:[^\s'"\\]|\\")`
      : content("'");
    return new RegExp(String.raw`${key}(\\?["'])((?<=')(?:${single})|(?<=")(?:${content('"')}))\3`, "gi");
  }
  const quoted = String.raw`(\\?["'])(${content(`'"`)})\3`;
  // Mindestlänge und Ausnahmen gelten für den ursprünglichen Treffer (Gruppe 5).
  // Nur Gruppe 6 verbrauchen, damit der Folgeschlüssel erhalten bleibt. Sonst
  // würde etwa eine Zahl vor der Pipe nachträglich als JSON-Literal gelten.
  const char = String.raw`[^\s"'\\,;(){}<>\[\]&${pipe}\x60]`;
  const bare = String.raw`(?=(${char}{6,}))(?!${quotedAssignmentAhead})(${char}+?)(?=${quotedAssignmentAhead}|[\s"'\\,;)}<>\[\]&${pipe}\x60]|$)`;
  return new RegExp(`${key}(?:${quoted}|${bare})`, "gi");
}
// In Protokollen kann eine Pipe zum Wert gehören. Dort immer den ganzen Treffer
// schwärzen. Für die Wiedererkennung die nächste Shell-Zuweisung getrennt lesen.
const KEYED_VALUE = keyedValuePattern("");
const SHELL_KEYED_VALUE = keyedValuePattern("|");
const MIXED_VALUE = keyedValuePattern("", "raw");
const JSON_MIXED_VALUE = keyedValuePattern("", "json");
/** Werte, die keine Zugangsdaten sind: Variablenbezüge ($X, %X%, process.env.X), Versionsangaben, Pfade, URLs. */
const NOT_SECRET = /^(?:\$|%|process\.env\.|[\^~<>=]*\d+(?:\.[\dx*]+)+(?:[-+][\w.]+)?$|\.{0,2}\/|~\/|[a-z][a-z0-9+.-]*:\/\/)/i;
/**
 * Reine JSON-Literale ohne Anführungszeichen (Zahl, true/false/null) sind nie Zugangswerte: Sie stehen in Ergebniszeilen
 * (`"output_tokens":654321`, `max_tokens: 4096000`); geschwärzt wäre die Zeile kein gültiges JSON mehr und der Verbrauch verloren.
 */
const JSON_LITERAL = /^(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)$/i;

/** Bezeichner oder Zugriffskette im Quelltext (`getToken`, `string`, `config.apiKey`), kein Zugangswert. */
const IDENTIFIER = /^[A-Za-z_$]+$|^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;

/**
 * Werte mit Leerzeichen werden nur hinter Schlüsseln geschwärzt, die auf das Stichwort enden (`DB_PASSWORD`, `apiKey`, `client_secret`,
 * `passphrase`), nicht hinter Namen wie `tokenMessage`, `passwordHint` oder `keyboard`: Dort stehen meist Hinweistexte.
 */
const SPACED_VALUE_KEY = /(?:pass(?:word|wd|phrase)?|secret|token|key|credential)s?\\?["']?[ \t]*[:=][ \t]*$/i;

function keyedValue(m: string, key: string, _q: string, quote: string | undefined, quoted: string | undefined, bare: string | undefined) {
  const value = quoted ?? bare ?? "";
  if (NOT_SECRET.test(value)) return m;
  if (quoted !== undefined) {
    if (/\s|\\t/.test(quoted) && !SPACED_VALUE_KEY.test(key)) return m;
    return `${key}${quote}${MASK}${quote}`;
  }
  // Ausnahme: Ohne Anführungszeichen am Schlüssel (`PASSWORD=12345678`, `db_pass: 98765432`) ist eine Zahl hinter einem
  // Passwort-, Secret- oder Credential-Namen ein Zugangswert und wird geschwärzt (keine JSON-Zeile, die ungültig würde).
  if (bare !== undefined && JSON_LITERAL.test(bare) && (_q !== "" || !/pass|secret|credential/i.test(key))) return m;
  // Ohne Anführungszeichen in Quelltext-Schreibweise (`token = getToken`, `token: string`) bleiben Bezeichner stehen;
  // eine Zuweisung ohne Leerzeichen (`NAME=Wert`, Umgebungsvariable) wird immer geschwärzt.
  if (bare !== undefined && !/\S=$/.test(key) && IDENTIFIER.test(bare)) return m;
  if (bare !== undefined && /^[A-Za-z_][\w.-]*[:=]$/.test(bare)) return m; // leerer Wert, danach beginnt der nächste Schlüssel
  return key + MASK;
}

// Bei gemischten Zitaten und Folgezuweisungen kann ein " ein JSON-Feld beenden.
// JSON nicht neu serialisieren (Zahlen, Leerraum und Escape-Sequenzen erhalten).
function redactByLine(text: string, apply: (line: string, json: boolean) => string) {
  if (!text.includes('"') || !/['|&;<>]/.test(text)) return apply(text, false);
  return text.replace(/[^\r\n]+/g, line => {
    if (/^[+-]?[ \t]*[{"\[]/.test(line)) {
      try { JSON.parse(line.replace(/^[+-]/, "")); } catch { return apply(line, false); }
      return apply(line, true);
    }
    return apply(line, false);
  });
}

/**
 * Gemeinsame Musterregeln ohne Kenntnis der Werte: Anbieterformate, JWT, PEM, Passwortteil von URLs und Werte hinter
 * Schlüsselnamen. Ersetzt nur innerhalb von Zeichenketten-Inhalten, JSON-Zeilen bleiben gültig. Genutzt von `redactProtocol`
 * und `redact` (main.ts).
 */
export function redactPatterns(text: string): string {
  let out = text;
  for (const re of Object.values(TOKEN_PATTERNS)) out = out.replace(re, MASK);
  out = out.replace(URL_PASSWORD, `$1${MASK}`).replace(KEYED_VALUE, keyedValue);
  // Ein erlaubter Variablenbezug kann im breiten Treffer die nächste Zuweisung verdecken.
  if (out.includes("|")) out = out.replace(SHELL_KEYED_VALUE, keyedValue);
  if (!out.includes("'") || !out.includes('"')) return out;
  return redactByLine(out, (line, json) => line.replace(json ? JSON_MIXED_VALUE : MIXED_VALUE, keyedValue));
}

/** Bekannte Zugangsvariablen. Ein einfach zitiertes Wort kann Leerzeichen
 * und Operatoren enthalten. Ein direkt angehängter Rest gehört noch zum Wort. */
export function secretAssignment(mode: "public" | "protocol" | "shell" | "json"): RegExp {
  const key = "(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|GH_TOKEN|GITHUB_TOKEN)=";
  // In JSON gehört nur ein maskiertes Doppelquote zum Feldinhalt.
  const single = mode === "json" ? String.raw`'[^'"\\\r\n]*(?:\\[^\r\n][^'"\\\r\n]*)*'` : String.raw`'[^'\r\n]*'`;
  // Nur die Wiedererkennung trennt am Operator. Die Ausgabe schützt wie
  // bisher den ganzen zusammenhängenden Text, auch bei kurzen Folgewerten.
  if (mode === "shell") {
    const word = String.raw`[^\s"\\|&;<>]`;
    return new RegExp(String.raw`${key}(?![$%])(?:${single}${word}*|${word}+)`, "g");
  }
  const double = String.raw`"[^"\r\n]*"`;
  // Am Anfang darf ein " auch das Ende eines JSON-Felds sein. Diese Form
  // übernimmt im Protokoll KEYED_VALUE (inkl. Prüfung auf Variablenbezüge).
  const quoted = mode === "public" ? `(?:${single}|${double})` : single;
  const part = mode === "public" ? String.raw`\S` : String.raw`[^\s"\\]`;
  const stop = `(?=${quotedAssignmentAhead}|(?!${part}))`;
  const tail = `${part}*?${stop}`;
  const followingQuote = mode === "json" ? String.raw`\\"[^"\\\r\n]*\\"` : double;
  const follow = `${nextKey}(?:${single}|${followingQuote})`;
  const guard = mode === "public" ? "" : "(?![$%])";
  const first = `(?:${quoted}${tail}|(?=${quotedAssignmentAhead})|${part}+?${stop})`;
  return new RegExp(`${key}${guard}${first}(?:${follow}${tail})*`, "g");
}
const PROTOCOL_ASSIGNMENT = secretAssignment("protocol");
const JSON_ASSIGNMENT = secretAssignment("json");
const SHELL_ASSIGNMENT = secretAssignment("shell");
const AUTHORIZATION = /\b(Bearer|token) [A-Za-z0-9._~+/=-]{16,}/gi;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Formen, in denen ein Zugangswert in einer JSON-Zeilen-Datei stehen kann: roh, JSON-maskiert, mit \u-Maskierung. */
function forms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = json.replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return [...new Set([json, ascii, ascii.replace(/\\u([0-9a-f]{4})/g, (_, h) => "\\u" + h.toUpperCase()), value])];
}

function knownValues(secrets: string[]) {
  const values = [...new Set(secrets.map((s) => s.trim()).filter((s) => s.length >= 8))].flatMap(forms)
    .sort((a, b) => b.length - a.length);
  return values.length ? new RegExp(values.map(escapeRe).join("|"), "g") : null;
}

/** Schwärzt bekannte Werte und Muster. Der Vergleich mit diesem Ergebnis bleibt die verbindliche Patch-Sperre. */
export function redactProtocol(text: string, secrets: string[]): string {
  const known = knownValues(secrets);
  const out = known ? text.replace(known, MASK) : text;
  const clean = redactByLine(out, (line, json) =>
    line.replace(json ? JSON_ASSIGNMENT : PROTOCOL_ASSIGNMENT, "$1=[entfernt]"));
  return redactPatterns(clean).replace(AUTHORIZATION, "$1 " + MASK);
}

function* keyedMatches(text: string, pattern: RegExp) {
  for (const m of text.matchAll(pattern)) {
    if (pattern === MIXED_VALUE && !m[4].includes(m[3].endsWith("'") ? '"' : "'")) continue;
    if (pattern === JSON_MIXED_VALUE && !m[4].includes('\\"')) continue;
    // Nach der Trennung ist ein kurzer Präfix kein eigenständiger Treffer.
    // Sonst könnte schon „git“ im Kopf jeden bereinigten Folgepatch sperren.
    if (m[6] !== undefined && m[6].length < 6) continue;
    if (keyedValue(m[0], m[1], m[2], m[3], m[4], m[5]) !== m[0]) {
      yield { index: m.index, pattern: "KEYED_VALUE", value: m[4] ?? m[6] };
    }
  }
}

// Bei gleicher Position zählt der Shell-Wert. Ist der Teil vor der Pipe zu
// kurz, bleibt der vollständige Protokolltreffer geschützt. Beide Suchen
// laufen in Textreihenfolge, ohne alle Treffer zwischenspeichern zu müssen.
function* assignmentMatches(text: string) {
  if (!text.includes("|")) return yield* keyedMatches(text, KEYED_VALUE);
  const broad = keyedMatches(text, KEYED_VALUE);
  let next = broad.next();
  for (const hit of keyedMatches(text, SHELL_KEYED_VALUE)) {
    while (!next.done && next.value.index < hit.index) {
      yield next.value;
      next = broad.next();
    }
    if (!next.done && next.value.index === hit.index) next = broad.next();
    yield hit;
  }
  if (!next.done) yield next.value;
  yield* broad;
}

/** Diagnose auf dem Original, damit frühere Ersetzungen (auch mehrzeiliges PEM) keine Positionen verschieben.
 * Bekannte Werte zuerst, damit sie auch bei begrenzter Ausgabe immer die Nachbesserung sperren. */
function* protocolMatches(text: string, secrets: string[]) {
  const known = knownValues(secrets);
  if (known) for (const m of text.matchAll(known)) yield { index: m.index, pattern: "KNOWN_SECRET", value: m[0] };
  for (const m of text.matchAll(SHELL_ASSIGNMENT)) {
    const value = m[0].slice(m[1].length + 1);
    if (value !== "[entfernt]") yield { index: m.index, pattern: "PROTOCOL_ASSIGNMENT", value };
  }
  for (const [name, re] of Object.entries(TOKEN_PATTERNS)) {
    for (const m of text.matchAll(re)) yield { index: m.index, pattern: "TOKEN_PATTERNS." + name, value: m[0] };
  }
  for (const m of text.matchAll(URL_PASSWORD)) yield { index: m.index, pattern: "URL_PASSWORD", value: m[0].slice(m[1].length) };
  yield* assignmentMatches(text);
  if (text.includes("'") && text.includes('"')) {
    yield* keyedMatches(text, MIXED_VALUE);
    if (text.includes('\\"')) yield* keyedMatches(text, JSON_MIXED_VALUE);
  }
  for (const m of text.matchAll(AUTHORIZATION)) {
    yield { index: m.index, pattern: m[1].toUpperCase(), value: m[0].slice(m[1].length + 1) };
  }
}

// Markdown, Anführungszeichen und Shell-Trenner können im Treffer stecken, im Folgepatch aber fehlen.
// Nur die Ränder abschneiden, auch bei langen Zeichenfolgen linear. Nie nach dem leeren Text suchen.
function* repeatedValues(value: string) {
  // Im Folgepatch kann derselbe Wert ohne die JSON-Maskierung stehen.
  if (value.includes('\\"')) yield* trimmedValues(value.replaceAll('\\"', '"'));
  yield* trimmedValues(value);
}

function* trimmedValues(value: string) {
  const edges = " \t.,;:!?*_`~'\"„“”‚‘’«»‹›|&<>()[]{}";
  let start = 0, end = value.length;
  while (start < end && edges.includes(value[start])) start++;
  while (end > start && edges.includes(value[end - 1])) end--;
  const min = 6; // Mindestlänge aus KEYED_VALUE
  if (end - start >= min) {
    yield value.slice(start, end);
    return;
  }
  // Kürzere Reste wie „git“ würden jeden Diffkopf sperren. Randzeichen können aber
  // zum Wert gehören. Jede mögliche Mindestform muss den gesamten Kern enthalten.
  if (start === end) end = 0; // Nur Sonderzeichen: kein fester Kern.
  for (let i = Math.max(0, end - min); i <= start && i + min <= value.length; i++) {
    yield value.slice(i, i + min);
  }
  // Auch bisher erfasste kurze Werte ohne abschließende Satzzeichen schützen.
  let stop = value.length;
  while (stop && ".,;:!?".includes(value[stop - 1])) stop--;
  if (value.length < min || (stop && stop < min)) yield value.slice(0, stop) || value;
}

/** Nur Positionen und Klassen verlassen die Schwärzung. Ein an anderer Stelle erkannter Wert kann auch
 * im Dateinamen stehen, dort ohne Schlüsselwort. Bei zu vielen Treffern alle Namen vorsorglich verbergen. */
export function protocolLocations(text: string, secrets: string[], limit: number) {
  const matches: { index: number; pattern: string }[] = [];
  const values = new Map<string, string>();
  let overflow = false;
  for (const { index, pattern, value } of protocolMatches(text, secrets)) {
    if (matches.length < limit) matches.push({ index, pattern });
    // Ein PEM-Block kann über viele Diffzeilen verteilt sein. Keine seiner Zeilen als Dateinamen ausgeben.
    if (pattern === "TOKEN_PATTERNS.pem") {
      for (const row of value.split(/\r?\n|\\{1,8}[nrt]/)) {
        const part = row.replace(/^[+ -]/, "").trim();
        if (part) values.set(part, pattern);
        if (values.size > limit) break;
      }
    } else {
      for (const form of repeatedValues(value)) {
        values.set(form, pattern);
        if (values.size > limit) break;
      }
      if (pattern === "TOKEN_PATTERNS.slackWebhook") {
        let end = value.length;
        while (end && value[end - 1] === "/") end--;
        const tail = value.slice(value.lastIndexOf("/", end - 1) + 1, end);
        if (tail) values.set(tail, pattern);
      }
    }
    // Die Zahl der Vergleiche mit dem bis zu 4 MB großen Folgepatch bleibt begrenzt.
    if (values.size > limit) { overflow = true; break; }
  }
  // Auch ohne das ursprüngliche Schlüsselwort darf derselbe Wert nicht wieder ausgegeben werden.
  const repeated = (candidate: string) => {
    for (const [value, pattern] of values) {
      const index = candidate.indexOf(value);
      if (index >= 0) return { index, pattern };
    }
  };
  const safe = (file: string) => !overflow && !repeated(file) && redactProtocol(file, secrets) === file;
  return { matches, safe, repeated, overflow };
}

/**
 * Neue Datei mit Rechten 0600 anlegen; vorhandene Dateien (auch Links) werden nie überschrieben. Liefert false bei Namensgleichheit.
 * Scheitert das Schreiben, wird die angefangene Datei wieder entfernt. `owner` übergibt die Datei einem anderen Konto, über den
 * offenen Dateigriff und damit ohne Links zu folgen.
 */
export function createPrivate(path: string, content: string, owner?: { uid: number; gid: number }): boolean {
  let fd: number;
  try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; throw e; }
  try {
    fchmodSync(fd, 0o600); // unabhängig von der umask
    const buf = Buffer.from(content, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    if (owner && owner.uid !== process.getuid?.()) fchownSync(fd, owner.uid, owner.gid);
  } catch (e) { rmSync(path, { force: true }); throw e; } finally { closeSync(fd); }
  return true;
}

/** Entfernt ältere Protokollkopien über die Begrenzung hinaus. Nur normale Dateien mit PROTOCOL_SUFFIX. */
export function pruneProtocols(runsDir: string, retention: ProtocolRetention, now = Date.now()) {
  const copies: { path: string; name: string; mtime: number }[] = [];
  for (const name of readdirSync(runsDir)) {
    if (!name.endsWith(PROTOCOL_SUFFIX)) continue;
    const path = join(runsDir, name);
    try {
      const st = lstatSync(path);
      if (st.isFile()) copies.push({ path, name, mtime: st.mtimeMs });
    } catch {}
  }
  copies.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)); // neueste zuerst
  const oldest = now - retention.maxAgeDays * 86_400_000;
  copies.forEach((c, i) => {
    if (i >= retention.maxCount || c.mtime < oldest) rmSync(c.path, { force: true });
  });
}

/**
 * Legt eine geschwärzte Kopie von `<jobDir>/claude.jsonl` als `<runsDir>/<base>.protokoll.jsonl` ab (Rechte 0600) und begrenzt
 * danach die Zahl und das Alter der Kopien. Liefert den Pfad der Kopie oder null, wenn es kein Protokoll gibt.
 * Wirft bei Schreibfehlern; der Aufrufer fängt das ab, damit die Auswertung des Laufs weiterläuft.
 */
export function keepProtocol(o: { jobDir: string; runsDir: string; base: string; secrets: string[]; retention?: ProtocolRetention; now?: number }): string | null {
  let text = readJobFile(join(o.jobDir, "claude.jsonl"), PROTOCOL_MAX_BYTES);
  if (text === null) return null;
  if (Buffer.byteLength(text, "utf8") >= PROTOCOL_MAX_BYTES) text = text.slice(text.indexOf("\n") + 1); // angeschnittene erste Zeile
  const content = redactProtocol(text, o.secrets);
  const dir = o.runsDir;
  mkdirSync(dir, { recursive: true });
  let path = "";
  for (let i = 0; ; i++) {
    path = join(dir, `${o.base}${i ? `-${i}` : ""}${PROTOCOL_SUFFIX}`);
    if (createPrivate(path, content)) break;
  }
  pruneProtocols(dir, o.retention ?? DEFAULT_PROTOCOL_RETENTION, o.now);
  return path;
}
