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

// Python-Literalpräfixe. Die Schreibung ist auch bei kombinierten Präfixen je Buchstabe frei.
const PYTHON_PREFIX = "(?:[bBfFtT][rR]|[rR][bBfFtT]|[bBfFrRtTuU])";

// Derselbe Literalinhalt für alle Zuweisungen; close verweist auf das öffnende Anführungszeichen.
function quotedValue(close: string) {
  return String.raw`(\\?["'])([^\s"'\\]{6,}(?=${close})|[^\s"'\\,+)](?:[^"'\\\r\n]|\\t){4,}[^\s"'\\](?=${close}(?:[\s,;|&<>)}\]"\\]|$)))${close}`;
}

const KEY_ASSIGNMENT = String.raw`((?<![A-Za-z0-9_.-])(\\?["']?)[A-Za-z0-9_.-]{0,64}(?:pass|secret|token|key|credential)[A-Za-z0-9_.-]{0,64}\2[ \t]*[:=][ \t]*)`;

/**
 * Werte hinter Schlüsselnamen mit PASS, SECRET, TOKEN, KEY oder CREDENTIAL (Groß-/Kleinschreibung egal):
 * `NAME=Wert`, `NAME: Wert`, `"NAME": "Wert"`, auch JSON-maskiert (`\"NAME\": \"Wert\"`).
 * Zwischen Schlüssel, Trenner und Wert nur Leerzeichen/Tab, kein Zeilenumbruch. Werte in Anführungszeichen dürfen Leerzeichen und Tabs
 * enthalten (`PASSWORD="my secret phrase"`, in JSON-Zeilen auch `\\t`), enden aber spätestens am Zeilenende
 * bzw. am nächsten Anführungszeichen oder Backslash (eindeutig, damit linear). Gegen Fehltreffer im Quelltext beginnt und endet ein
 * solcher Wert ohne Leerraum, beginnt nicht mit `,` `+` `)` und hinter dem schließenden Anführungszeichen folgt Leerraum, Satzzeichen
 * oder das Ende (sonst träfe `"token: ", value, "…"` die Strecke zwischen zwei Zeichenketten); siehe auch `SPACED_VALUE_KEY`.
 * Vor und nach dem Stichwort höchstens 64 Zeichen Schlüsselname: Ohne Grenze kostete ein langer Lauf ohne Trenner (`tokentoken…`) quadratisch viel Backtracking.
 * Gruppen: 1 Schlüssel samt Trenner, 2 Anführungszeichen des Schlüssels, 3 Anführungszeichen des Werts,
 * 4 Wert in Anführungszeichen, 5 Wert ohne.
 */
function keyedValuePattern(mode: "protocol" | "shell" | "python") {
  const quoted = quotedValue(String.raw`\3`);
  if (mode === "python") return new RegExp(`${KEY_ASSIGNMENT}${PYTHON_PREFIX}${quoted}`, "gi");
  const pipe = mode === "shell" ? "|" : "";
  const bare = String.raw`([^\s"'\\,;(){}<>\[\]&${pipe}\x60]{6,})(?=[\s"'\\,;)}<>\[\]&${pipe}\x60]|$)`;
  return new RegExp(`${KEY_ASSIGNMENT}(?:${quoted}|${bare})`, "gi");
}
// In Protokollen kann eine Pipe zum Wert gehören. Dort immer den ganzen Treffer
// schwärzen. Für die Wiedererkennung die nächste Shell-Zuweisung getrennt lesen.
const KEYED_VALUE = keyedValuePattern("protocol");
const SHELL_KEYED_VALUE = keyedValuePattern("shell");
const PYTHON_KEYED_VALUE = keyedValuePattern("python");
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

// Zusätzlicher Durchlauf für Python-Literale. Die bisherigen Muster laufen weiterhin
// unabhängig, auch wenn in einem harmlosen äußeren String eine zweite Zuweisung steht.
const LITERAL_START = new RegExp(`${KEY_ASSIGNMENT}(?:${PYTHON_PREFIX})?("""|'''|"|')`, "gi");
const EXACT_KEY = new RegExp(`^${KEY_ASSIGNMENT}$`, "i");
const COMPACT_MASK = "[entfernt]";
type LiteralHit = { index: number; start: number; end: number; value: string };

function* literalHits(text: string): Generator<LiteralHit> {
  const starts = new RegExp(LITERAL_START);
  let m: RegExpExecArray | null;
  while ((m = starts.exec(text))) {
    const quote = m[3], triple = quote.length === 3, start = starts.lastIndex;
    let end = start, complex = triple;
    while (end < text.length && !text.startsWith(quote, end)) {
      const ch = text[end];
      if (!triple && (ch === "\n" || ch === "\r")) break;
      if (ch === "\\") { complex = true; end += Math.min(2, text.length - end); }
      else { if (ch === "'" || ch === '"') complex = true; end++; }
    }
    if (!complex || end - start < 6 || !text.startsWith(quote, end)) continue;
    // Bei einer unzitierten Beschriftung vor ":" kann das vermeintliche
    // öffnende Anführungszeichen das Ende des Beschriftungstextes sein.
    if (!triple && !m[2] && m[1].trimEnd().endsWith(":") && /^[,+)]/.test(text[start])) continue;
    const value = text.slice(start, end);
    if (value === MASK || value === COMPACT_MASK || NOT_SECRET.test(value) || (/\s/.test(value) && !SPACED_VALUE_KEY.test(m[1]))) continue;
    yield { index: m.index, start, end, value };
    starts.lastIndex = end + quote.length;
  }
}

// In JSONL gehört eingebetteter Quelltext zu genau einem String. Seine Escapes
// erst dekodieren, dann Fundpositionen auf die unveränderte Eingabe zurückführen.
function* complexLiteralHits(text: string): Generator<LiteralHit> {
  if (!/['\\]|"{3}/.test(text)) return;
  if (!/^\s*[{\[]/.test(text)) { yield* literalHits(text); return; }
  let from = 0;
  for (const row of text.matchAll(/^[ \t]*[{\[].*$/gm)) {
    if (!/['\\]|"{3}/.test(row[0])) continue;
    try { JSON.parse(row[0]); } catch { continue; }
    for (const h of literalHits(text.slice(from, row.index))) {
      yield { ...h, index: from + h.index, start: from + h.start, end: from + h.end };
    }
    const tokens = row[0].matchAll(/"(?:[^"\\]|\\.)*"/g);
    let prior: RegExpMatchArray | undefined;
    for (const token of tokens) {
      const at = row.index + token.index, raw = token[0], source: string = JSON.parse(raw);
      if (prior && /^[ \t]*:[ \t]*$/.test(row[0].slice(prior.index! + prior[0].length, token.index))
          && /['"\\]/.test(source) && source.length >= 6 && !NOT_SECRET.test(source)) {
        const key = prior[0] + ":";
        if (EXACT_KEY.test(key) && (!/\s/.test(source) || SPACED_VALUE_KEY.test(key))) {
          yield { index: row.index + prior.index!, start: at + 1, end: at + raw.length - 1, value: source };
          prior = token;
          continue;
        }
      }
      prior = token;
      let unit = 0, pos = 1;
      const offset = (target: number) => {
        while (unit < target) {
          pos += raw[pos] !== "\\" ? 1 : raw[pos + 1] === "u" ? 6 : 2;
          unit++;
        }
        return at + pos;
      };
      for (const h of literalHits(source)) {
        yield { index: offset(h.index), start: offset(h.start), end: offset(h.end), value: h.value };
      }
    }
    from = row.index + row[0].length;
  }
  for (const h of literalHits(text.slice(from))) {
    yield { ...h, index: from + h.index, start: from + h.start, end: from + h.end };
  }
}

function maskComplexLiterals(text: string) {
  let out = "", from = 0;
  for (const hit of complexLiteralHits(text)) {
    // Ein Marker ohne Leerzeichen verkürzt den nachfolgenden Schutz kompakter NAME=Wert-Zuweisungen nicht.
    out += text.slice(from, hit.start) + COMPACT_MASK;
    from = hit.end;
  }
  return from ? out + text.slice(from) : text;
}

function keyedValue(m: string, key: string, _q: string, quote: string | undefined, quoted: string | undefined, bare: string | undefined) {
  const value = quoted ?? bare ?? "";
  if (NOT_SECRET.test(value)) return m;
  if (quoted !== undefined && /\s|\\t/.test(quoted) && !SPACED_VALUE_KEY.test(key)) return m;
  // Ausnahme: Ohne Anführungszeichen am Schlüssel (`PASSWORD=12345678`, `db_pass: 98765432`) ist eine Zahl hinter einem
  // Passwort-, Secret- oder Credential-Namen ein Zugangswert und wird geschwärzt (keine JSON-Zeile, die ungültig würde).
  if (bare !== undefined && JSON_LITERAL.test(bare) && (_q !== "" || !/pass|secret|credential/i.test(key))) return m;
  // Ohne Anführungszeichen in Quelltext-Schreibweise (`token = getToken`, `token: string`) bleiben Bezeichner stehen;
  // eine Zuweisung ohne Leerzeichen (`NAME=Wert`, Umgebungsvariable) wird immer geschwärzt.
  if (bare !== undefined && !/\S=$/.test(key) && IDENTIFIER.test(bare)) return m;
  if (bare !== undefined && /^[A-Za-z_][\w.-]*[:=]$/.test(bare)) return m; // leerer Wert, danach beginnt der nächste Schlüssel
  // Alles vor dem Wert behalten, einschließlich Python-Präfix und ggf. JSON-maskierter Anführungszeichen.
  return quote ? m.slice(0, -(value.length + quote.length)) + MASK + quote : key + MASK;
}

/**
 * Gemeinsame Musterregeln ohne Kenntnis der Werte: Anbieterformate, JWT, PEM, Passwortteil von URLs und Werte hinter
 * Schlüsselnamen. Ersetzt nur innerhalb von Zeichenketten-Inhalten, JSON-Zeilen bleiben gültig. Genutzt von `redactProtocol`
 * und `redact` (main.ts).
 */
export function redactPatterns(text: string, assignments?: RegExp): string {
  let out = maskComplexLiterals(text);
  if (assignments) out = out.replace(assignments, "$1=[entfernt]");
  for (const re of Object.values(TOKEN_PATTERNS)) out = out.replace(re, MASK);
  out = out.replace(URL_PASSWORD, `$1${MASK}`)
    .replace(PYTHON_KEYED_VALUE, (match, key, keyQuote, quote, value) => keyedValue(match, key, keyQuote, quote, value, undefined))
    .replace(KEYED_VALUE, keyedValue);
  // Ein erlaubter Variablenbezug kann im breiten Treffer die nächste Zuweisung verdecken.
  return out.includes("|") ? out.replace(SHELL_KEYED_VALUE, keyedValue) : out;
}

// Bei diesen Namen greift die spezielle Schwärzung zuerst. Ein Präfix vor dem
// öffnenden Anführungszeichen gehört zum Literal und ist kein eigener Wert.
const PYTHON_ASSIGNMENT = PYTHON_PREFIX + quotedValue(String.raw`\2`);

/** Zuweisungen bekannter Zugangsvariablen. Hinter einem Literal auch den bislang maskierten Tokenrest erfassen. */
export const secretAssignment = (value: string, tail = value): RegExp =>
  new RegExp(`(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|GH_TOKEN|GITHUB_TOKEN)=(?:${PYTHON_ASSIGNMENT}(?:${tail})?|${value})`, "g");
const protocolBare = String.raw`[^\s"\\]+`;
const shellBare = String.raw`[^\s"\\|&;<>]+`;
const PROTOCOL_ASSIGNMENT = secretAssignment(`(?![$%])${protocolBare}`, protocolBare);
const SHELL_ASSIGNMENT = secretAssignment(String.raw`(?![$%])(?:'[^'\r\n]+'|${shellBare})`, shellBare);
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
  return redactPatterns(out, PROTOCOL_ASSIGNMENT).replace(AUTHORIZATION, "$1 " + MASK);
}

function* keyedMatches(text: string, pattern: RegExp) {
  for (const m of text.matchAll(pattern)) {
    if (keyedValue(m[0], m[1], m[2], m[3], m[4], m[5]) !== m[0]) {
      yield { index: m.index, pattern: "KEYED_VALUE", value: m[4] ?? m[5] };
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
  for (const { index, value } of complexLiteralHits(text)) yield { index, value, pattern: "KEYED_VALUE" };
  yield* assignmentMatches(text);
  yield* keyedMatches(text, PYTHON_KEYED_VALUE);
  for (const m of text.matchAll(AUTHORIZATION)) {
    yield { index: m.index, pattern: m[1].toUpperCase(), value: m[0].slice(m[1].length + 1) };
  }
}

// Markdown, Anführungszeichen und Shell-Trenner können im Treffer stecken, im Folgepatch aber fehlen.
// Nur die Ränder abschneiden, auch bei langen Zeichenfolgen linear. Nie nach dem leeren Text suchen.
function* repeatedValues(value: string) {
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
  const shortPathParts = new Set<string>();
  let overflow = false;
  for (const { index, pattern, value } of protocolMatches(text, secrets)) {
    if (matches.length < limit && !matches.some(hit => hit.index === index && hit.pattern === pattern)) {
      matches.push({ index, pattern });
    }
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
      if (pattern === "KEYED_VALUE" && /[\r\n]/.test(value)) {
        for (const row of value.split(/\r?\n/)) {
          const part = row.replace(/^[+ -]/, "").trim();
          if (part.length >= 6) values.set(part, pattern);
          else if (part) shortPathParts.add(part);
          if (values.size + shortPathParts.size > limit) break;
        }
      }
      if (pattern === "TOKEN_PATTERNS.slackWebhook") {
        let end = value.length;
        while (end && value[end - 1] === "/") end--;
        const tail = value.slice(value.lastIndexOf("/", end - 1) + 1, end);
        if (tail) values.set(tail, pattern);
      }
    }
    // Die Zahl der Vergleiche mit dem bis zu 4 MB großen Folgepatch bleibt begrenzt.
    if (values.size + shortPathParts.size > limit) { overflow = true; break; }
  }
  // Auch ohne das ursprüngliche Schlüsselwort darf derselbe Wert nicht wieder ausgegeben werden.
  const repeated = (candidate: string) => {
    for (const [value, pattern] of values) {
      const index = candidate.indexOf(value);
      if (index >= 0) return { index, pattern };
    }
  };
  const safe = (file: string) => !overflow && !repeated(file) &&
    ![...shortPathParts].some(part => file.includes(part)) && redactProtocol(file, secrets) === file;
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
