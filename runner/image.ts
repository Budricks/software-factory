// Job-Image eines Repos: das konfigurierte Basis-Image oder, falls das Repo .factory/Dockerfile hat,
// ein darauf aufbauendes Projekt-Image. Docker und GitHub kommen von außen (im Test gefälscht).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Docker- und GitHub-Aufrufe, wie sie der Runner bereitstellt. */
export type ImageIo = {
  gh: (args: string[]) => Promise<string>;
  docker: (args: string[], env?: Record<string, string>, timeoutMs?: number) => Promise<string>;
  log: (event: string, data: Record<string, unknown>) => void;
};

/** Zeitlimit für den Bau eines Projekt-Images */
export const BUILD_TIMEOUT_MS = 45 * 60_000;

/** Was gebaut wird: der Dockerfile-Text, die Build-Argumente und ggf. das ersetzte feste Basis-Image. */
export type BuildPlan = { dockerfile: string; buildArgs: Record<string, string>; replaced?: string };

/** Eine Dockerfile-Anweisung über ihre Zeilen (Fortsetzungszeilen und Heredocs eingeschlossen). */
type Instruction = { keyword: string; args: string; first: number; last: number };

/**
 * Zerlegtes Dockerfile: die Anweisungen und die Zeilennummern (ab 0) der Heredoc-Inhalte samt Ende-Markierung.
 * `heredocsUnambiguous` ist nur wahr, wenn jedes `<<` im Dockerfile eindeutig so zerlegt wird wie bei BuildKit.
 */
type ParsedDockerfile = {
  instructions: Instruction[];
  heredocLines: Set<number>;
  heredocsUnambiguous: boolean;
  /** Zeilen (ab 0), ab denen der Text samt Fortsetzungszeilen eine FROM-Anweisung ergäbe, falls dort eine beginnt */
  fromStarts: number[];
};

/** Parser-Direktiven, die Docker kennt. Eine andere `# x=y`-Zeile ist ein Kommentar und beendet die Direktiven. */
const DIRECTIVES = ["syntax", "escape", "check"];

/**
 * Leerraum wie bei Go (`unicode.IsSpace`), mit dem BuildKit Zeilen links kürzt. JavaScripts `\s` weicht davon ab (U+0085
 * fehlt, U+FEFF ist zusätzlich dabei): Mit `\s` würde z. B. "\u0085FROM x" nicht als FROM-Zeile erkannt.
 */
const GO_SPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const trimGoSpaceStart = (s: string) => s.replace(new RegExp(`^${GO_SPACE}+`), "");

/** Ein Heredoc einer Anweisung: Ende-Markierung und ob `<<-` vor ihr Tabs entfernt. */
type Heredoc = { name: string; chomp: boolean };

/**
 * Ende-Markierungen der Heredocs in den Argumenten einer Anweisung, erkannt wie bei BuildKit: Die Argumente werden in
 * Wörter zerlegt (Anführungszeichen und `\` halten ein Wort zusammen), und nur ein Wort der Form `<<EOF`, `<<-"EOF"`
 * oder `2<<EOF` (am Wortanfang, optional mit Ziffern davor) eröffnet einen Heredoc. `<<` mitten im Wort
 * (`$((1<<y))`), in Anführungszeichen oder als `<<<` (Here-String der Shell) zählt nicht.
 */
function heredocWords(args: string): Heredoc[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  for (let i = 0; i <= args.length; i++) {
    const c = args[i];
    // Getrennt wird nur an Leerzeichen und Tabs: Ein exotischer Leerraum, den BuildKit nicht trennt, darf hier keinen
    // Heredoc eröffnen. Umgekehrt ergibt er höchstens einen Heredoc weniger, also eine strengere Prüfung.
    if (!quote && (c === undefined || c === " " || c === "\t")) {
      if (word) words.push(word);
      word = "";
      continue;
    }
    word += c ?? "";
    // `\` nimmt das nächste Zeichen mit, außer in '…'
    if (c === "\\" && quote !== "'" && i + 1 < args.length) word += args[++i];
    else if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
  }
  const result: Heredoc[] = [];
  for (const w of words) {
    const m = /^(\d*)<<(-?)([^<]*)$/.exec(w);
    // Anführungszeichen um den Namen entfallen wie in der Shell: <<"EOF" und <<'EOF' enden an EOF
    const name = m?.[3].replace(/(["'])(.*?)\1/g, "$2");
    if (name) result.push({ name, chomp: m![2] === "-" });
  }
  return result;
}

/** Anweisungen, in denen der Runner Heredocs liest. */
const HEREDOC_KEYWORDS = ["RUN", "COPY", "ADD"];

/** Ein Heredoc-Wort, das bei BuildKit und hier sicher gleich gelesen wird: `<<EOF`, `3<<-'EOF'`, `<<"EOF"`. */
const PLAIN_HEREDOC = /^\d*<<-?(\w+|'\w+'|"\w+")$/;

/**
 * Ob BuildKit die `<<` einer Anweisung sicher genauso liest wie `heredocWords`. Der Nachbau von BuildKits Lexer ist
 * nur für einfache Zeilen verlässlich: Sonst weicht er ab (Lexer-Fehler bei `${x` verwirft alle Heredocs der Zeile,
 * `<< A` mit Leerraum ist ein Heredoc, `ONBUILD RUN <<A` auch). Sicher ist eine Zeile ohne `<<`, oder eine RUN-,
 * COPY- oder ADD-Zeile aus druckbarem ASCII ohne `$`, `` ` ``, `\`, `[` (JSON-Form: dort liest BuildKit keinen
 * Heredoc), das Fortsetzungszeichen und Anführungszeichen, in der jedes Wort mit `<<` ein einfaches Heredoc-Wort ist
 * (Anführungszeichen nur um dessen Namen).
 */
function isHeredocUnambiguous(keyword: string, text: string, args: string, escape: string): boolean {
  if (!text.includes("<<")) return true;
  // Nur druckbares ASCII und Tabs: Exotischen Leerraum kürzt bzw. trennt BuildKit womöglich anders als JavaScript
  if (!/^[\t\x20-\x7e]*$/.test(text) || !HEREDOC_KEYWORDS.includes(keyword)) return false;
  // Bewusst schlicht an Leerzeichen und Tabs getrennt: Die erlaubten Wörter enthalten nichts, was anders trennen könnte
  return args.split(/[ \t]+/).every((w) => PLAIN_HEREDOC.test(w) ||
    (!w.includes("<<") && !/[$`\\"'[]/.test(w) && !w.includes(escape)));
}

/**
 * Zerlegt ein Dockerfile in Anweisungen: Parser-Direktiven, Kommentare, Fortsetzungszeilen und Heredocs beachtet.
 * Ein Heredoc ohne Ende-Markierung ist unlesbar: `unreadable` liefert dann den Grund.
 */
function instructions(lines: string[], unreadable: (reason: string) => Error): ParsedDockerfile {
  let escape = "\\";
  let i = 0;
  // Parser-Direktiven (`# syntax=…`, `# escape=…`) stehen nur ganz oben. Wie bei Docker endet der Block an der ersten
  // anderen Zeile, auch an einem Kommentar, einer Leerzeile oder einer unbekannten Direktive.
  for (; i < lines.length; i++) {
    // Wie bei BuildKit erst jeder Go-Leerraum vorn gekürzt (auch \v, U+00A0), dann die Direktive gelesen
    const m = /^#[\t\n\f\r ]*([a-zA-Z]+)[\t\n\f\r ]*=[\t\n\f\r ]*([^\t\n\f\r ]+)[\t\n\f\r ]*$/.exec(trimGoSpaceStart(lines[i]));
    if (!m || !DIRECTIVES.includes(m[1].toLowerCase())) break;
    if (m[1].toLowerCase() === "escape") escape = m[2];
  }
  const skippable = (line: string) => /^(#|$)/.test(trimGoSpaceStart(line));
  // Fortsetzung wie bei BuildKit (`\\[ \t]*$`): nach dem Fortsetzungszeichen nur Leerzeichen und Tabs
  const continued = new RegExp(`${escape.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \t]*$`);
  // Fortsetzungszeilen ab Zeile `start`: Kommentare und Leerzeilen dazwischen zählen nicht. Wie bei BuildKit wird die
  // Folgezeile ohne Trennzeichen und mit ihrem führenden Leerraum angehängt: Aus "echo ok\" und "<<EOF" wird
  // "echo ok<<EOF", also kein Heredoc am Wortanfang; ein Leerzeichen vor dem Fortsetzungszeichen bleibt erhalten.
  // Mit `limit` endet das Anhängen, sobald der Text so viele Zeichen nach dem führenden Leerraum der ersten Zeile hat
  // (nur für Zeilen mit Inhalt am Anfang gedacht, wie bei `fromStarts`).
  const join = (start: number, limit = Infinity) => {
    let last = start;
    const parts = [lines[start]];
    const indent = lines[start].length - trimGoSpaceStart(lines[start]).length;
    let length = lines[start].length;
    // Geprüft und gekürzt wird nur die zuletzt angehängte Zeile, nicht der wachsende Text (sonst quadratische Laufzeit).
    // Gleichwertig, denn angehängt werden nur Zeilen mit Inhalt: Die Markierung liegt ganz in der letzten Zeile.
    for (let mark = continued.exec(lines[last]); mark; mark = continued.exec(lines[last])) {
      parts[parts.length - 1] = lines[last].slice(0, mark.index);
      length -= lines[last].length - mark.index;
      if (length - indent >= limit) break;
      let next = last + 1;
      while (next < lines.length && skippable(lines[next])) next++;
      if (next >= lines.length) break;
      last = next;
      parts.push(lines[next]);
      length += lines[next].length;
    }
    return { text: parts.join(""), last };
  };
  // Jede Zeile, an der eine Anweisung beginnen könnte und die dann (samt Fortsetzungszeilen) eine FROM-Anweisung wäre,
  // auch über Zeilen geteilt ("FR\" und "OM x"). Als Einrückung zählt jeder Leerraum (JavaScript und Go). Das „f“
  // steht in der Zeile selbst (sonst zählt die spätere Zeile mit dem „f“), und fünf Zeichen entscheiden, ob es „FROM“
  // mit Leerraum oder Zeilenende dahinter ist. So bleibt die Prüfung auch bei vielen Fortsetzungszeilen linear.
  const fromStarts = lines.map((_, n) => n).filter((n) => /^[\s\u0085]*f/i.test(lines[n]) &&
    /^[\s\u0085]*from([\s\u0085]|$)/i.test(join(n, 5).text));
  const result: Instruction[] = [];
  const heredocLines = new Set<number>();
  let unambiguous = true;
  while (i < lines.length) {
    if (skippable(lines[i])) { i++; continue; }
    const first = i;
    const joined = join(i);
    const text = joined.text;
    i = joined.last + 1;
    // Schlüsselwort bis zum ersten Leerraum, wie bei BuildKit nur [\t\v\f\r ]. (JavaScripts \s enthielte U+FEFF:
    // Eine Zeile "\uFEFF" hätte dann kein Schlüsselwort.)
    const m = /^([^\t\v\f\r ]+)[\t\v\f\r ]*([\s\S]*)$/.exec(trimGoSpaceStart(text));
    if (!m) throw unreadable(`hat eine Anweisung ohne Inhalt (Zeile ${first + 1})`);
    const keyword = m[1].toUpperCase();
    const args = m[2].trim();
    if (!isHeredocUnambiguous(keyword, text, args, escape)) unambiguous = false;
    // Heredocs (`RUN <<EOF … EOF`): deren Inhalt ist keine Anweisung, auch wenn dort „FROM“ steht
    if (HEREDOC_KEYWORDS.includes(keyword)) {
      for (const { name, chomp } of heredocWords(args)) {
        // Ende-Markierung wie bei BuildKit genau verglichen, bei <<- nur ohne führende Tabs
        const ends = (line: string) => (chomp ? line.replace(/^\t+/, "") : line) === name;
        while (i < lines.length && !ends(lines[i])) heredocLines.add(i++);
        if (i >= lines.length) throw unreadable(`hat ein Heredoc ohne Ende-Markierung "${name}" (Zeile ${first + 1})`);
        heredocLines.add(i++);
      }
    }
    result.push({ keyword, args, first, last: i - 1 });
  }
  return { instructions: result, heredocLines, heredocsUnambiguous: unambiguous, fromStarts };
}

/**
 * Dauerhafte Ablehnung des Projekt-Dockerfiles (mehrstufig, kein FROM, unlesbar, zu groß): Ohne Änderung an der Datei
 * gelingt der Start nie. Vorübergehende Fehler (GitHub nicht erreichbar, Zeitlimit, Rate-Limit) sind ein normaler Error.
 */
export class DockerfileRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerfileRejected";
  }
}

/** Fehler, wenn das Projekt-Dockerfile nicht eindeutig auf das Basis-Image gebracht werden kann. */
function rejectionError(repo: string, reason: string): Error {
  return new DockerfileRejected(`Projekt-Image für ${repo} abgelehnt: .factory/Dockerfile ${reason}. ` +
    `Erwartet wird ein einstufiges Dockerfile, das mit "ARG BASE" und danach "FROM $BASE" beginnt ` +
    `(der Runner setzt BASE auf das konfigurierte Basis-Image). Es wurde nichts gebaut, der Job startet nicht.`);
}

/**
 * Bereitet den Bau eines Projekt-Images vor (rein, ohne Docker). Die Basis kommt als Build-Argument BASE.
 * - `ARG BASE` vor `FROM $BASE` / `FROM ${BASE}` / `FROM ${BASE:-…}`: unverändert. (`${BASE:+…}` liefert bei gesetztem
 *   BASE den Ersatzwert, zählt also als festes Image.)
 * - Genau ein `FROM` mit anderem Image (einstufig): wird auf `base` umgeschrieben, `replaced` nennt das alte Image.
 * - Mehrere `FROM`, kein `FROM` oder unlesbar: Fehler mit klarer Meldung, kein Bau.
 */
export function prepareBuild(repo: string, dockerfile: string, base: string): BuildPlan {
  const buildArgs = { BASE: base };
  if (dockerfile.includes("\0")) throw rejectionError(repo, "ist keine lesbare Textdatei");
  const lines = dockerfile.split("\n");
  // Wie bei BuildKit (trimNewline: alle \r und \n am Ende): \r am Zeilenende, auch mehrere, und ein BOM am
  // Dateianfang zählen nicht. So endet ein Heredoc auch an "EOF\r\r" wie bei BuildKit.
  const lineTexts = lines.map((l) => l.replace(/\r+$/, ""));
  lineTexts[0] = lineTexts[0].replace(/^\ufeff/, "");
  const { instructions: parsed, heredocLines, heredocsUnambiguous, fromStarts } = instructions(lineTexts, (reason) => rejectionError(repo, reason));
  const froms = parsed.filter((x) => x.keyword === "FROM");
  if (froms.length === 0) throw rejectionError(repo, "hat keine FROM-Zeile");
  if (froms.length > 1) throw rejectionError(repo, `hat ${froms.length} FROM-Zeilen (mehrstufig)`);
  const from = froms[0];
  // Sicherung: Jede weitere Zeile, ab der (samt Fortsetzungszeilen) FROM steht und die nicht in einem erkannten Heredoc
  // steht, gilt als zweite Stufe, auch wenn die Zerlegung sie nicht als eigene Anweisung zählt (z. B. nach einer
  // Fortsetzungszeile). Heredocs nimmt sie nur aus, wenn jedes `<<` im Dockerfile eindeutig wie bei BuildKit gelesen
  // wird. Sonst zählt auch eine FROM-Zeile im Heredoc, denn BuildKit könnte dort keinen Heredoc sehen (oder einen
  // anderen). So endet ein Projekt-Image nie still auf einem anderen als dem Basis-Image.
  const strayFrom = fromStarts.find((n) => n !== from.first && !(heredocsUnambiguous && heredocLines.has(n)));
  if (strayFrom !== undefined) throw rejectionError(repo, `hat eine weitere FROM-Zeile (Zeile ${strayFrom + 1}, mehrstufig)`);
  const words = from.args.split(/\s+/).filter((w) => w && !w.startsWith("--"));
  const [image, as, stage] = words;
  const stageOk = words.length === 1 || (words.length === 3 && as.toLowerCase() === "as");
  if (!image || !stageOk) throw rejectionError(repo, `hat eine nicht lesbare FROM-Zeile ("FROM ${from.args}")`);

  const argBase = parsed.slice(0, parsed.indexOf(from))
    .some((x) => x.keyword === "ARG" && x.args.split(/\s+/).some((a) => a.split("=")[0] === "BASE"));
  if (argBase && /^\$(BASE|\{BASE(:-[^}]*)?\})$/.test(image)) return { dockerfile, buildArgs };

  // Festes (oder ohne ARG BASE nicht gesetztes) Basis-Image: die FROM-Anweisung durch die Basis ersetzen.
  // --platform entfällt: Die Plattform ist die des konfigurierten Basis-Images.
  const cr = lines[from.first].endsWith("\r") ? "\r" : "";
  const replacement = `FROM ${base}${stage ? ` AS ${stage}` : ""}${cr}`;
  const rewritten = [...lines.slice(0, from.first), replacement, ...lines.slice(from.last + 1)].join("\n");
  return { dockerfile: rewritten, buildArgs, replaced: image };
}

/**
 * Kennung des Bauverfahrens im Tag. Tags ohne sie stammen vom alten Bau (ohne BASE, auf beliebigem FROM) und werden
 * nie wiederverwendet. Ändert sich das Bauverfahren erneut so, dass alte Images falsch wären: hochzählen.
 */
const BUILD_SCHEME = "b2";

/** Tag eines Projekt-Images: gebunden an Repo, Dockerfile-SHA, Basis-ID und Bauverfahren. */
export function projectTag(repo: string, dockerfileSha: string, baseId: string): string {
  return `${projectRepo(repo)}:${dockerfileSha.slice(0, 12)}-${shortId(baseId)}-${BUILD_SCHEME}`;
}

/** Image-Name (ohne Tag) der Projekt-Images eines Repos, z. B. `sf-job-budricks-hausverwaltung`. */
const projectRepo = (repo: string) => `sf-job-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`;

/** Die ersten 12 Zeichen einer Image-ID, ohne `sha256:`. */
const shortId = (id: string) => id.replace("sha256:", "").slice(0, 12);

/**
 * Lokaler Tag für genau die geprüfte Basis-ID. BuildKit nimmt `FROM sha256:<id>` nicht zuverlässig an (liest es als
 * Repo „sha256“ oder versucht zu ziehen); ein eigener Tag auf die ID bindet den Bau trotzdem an genau dieses Image.
 */
export const baseRef = (baseId: string) => `sf-base:${shortId(baseId)}`;

/**
 * Zerlegt eine Antwort von `gh api --include` in HTTP-Status (z. B. "HTTP 200") und Inhalt. Ohne Statuszeile gilt
 * die ganze Antwort als Inhalt und der Status als unbekannt.
 */
function splitResponse(raw: string): { status: string | null; body: string } {
  // Statuszeile, Header-Zeilen (nicht leer), dann eine Leerzeile
  const m = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n(?:[^\r\n][^\n]*\n)*\r?\n/.exec(raw);
  if (!m) return { status: null, body: raw };
  return { status: `HTTP ${m[1]}`, body: raw.slice(m[0].length) };
}

/** Inhalt der .factory/Dockerfile laut GitHub-API, oder null, wenn das Repo keine hat (404). */
async function fetchDockerfile(repo: string, io: ImageIo): Promise<{ sha: string; text: string } | null> {
  let raw: string;
  try {
    // --include: Statuszeile und Header vor dem Inhalt, damit eine Antwort ohne JSON ihren HTTP-Status nennen kann
    raw = await io.gh(["api", `repos/${repo}/contents/.factory/Dockerfile`, "--include"]);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/\(HTTP 404\)/.test(message)) return null;
    throw new Error(`Projekt-Image für ${repo}: .factory/Dockerfile konnte nicht von GitHub gelesen werden (${message}). ` +
      `Der Job startet nicht und wird später erneut versucht.`);
  }
  const { status, body } = splitResponse(raw);
  let file: { type?: string; sha: string; content?: string; encoding?: string; size?: number };
  try {
    file = JSON.parse(body);
  } catch {
    throw new Error(`Projekt-Image für ${repo}: GitHub hat beim Lesen von .factory/Dockerfile kein JSON geliefert ` +
      `(${status ?? "HTTP-Status unbekannt"}). Der Job startet nicht und wird später erneut versucht.`);
  }
  // JSON, das weder Objekt noch Liste ist (null, Text, Zahl): keine Antwort der Contents-API, also vorübergehend
  if (typeof file !== "object" || file === null) {
    throw new Error(`Projekt-Image für ${repo}: unerwartete Antwort von GitHub beim Lesen von .factory/Dockerfile ` +
      `(${status ?? "HTTP-Status unbekannt"}). Der Job startet nicht und wird später erneut versucht.`);
  }
  // Ein Ordner kommt als Liste von Einträgen, ein Verweis mit type "symlink" (Ziel außerhalb des Repos oder kein
  // Datei-Ziel) oder "submodule", beide ohne Inhalt: keine Datei, also nicht „zu groß“
  if (Array.isArray(file) || (file.type !== undefined && file.type !== "file")) {
    throw rejectionError(repo, "ist keine Datei (Ordner/Verweis)");
  }
  // Dateien über 1 MB liefert die API ohne Inhalt (encoding "none")
  if (file.encoding === "none" || typeof file.content !== "string") {
    throw rejectionError(repo, `ist zu groß, die GitHub-API liefert keinen Inhalt (${file.size ?? "?"} Bytes, Grenze 1 MB)`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.content, "base64"));
  } catch {
    throw rejectionError(repo, "ist keine lesbare Textdatei (kein gültiges UTF-8)");
  }
  return { sha: file.sha, text };
}

/**
 * Job-Image für ein Repo: Standard-Image oder, falls das Repo .factory/Dockerfile hat, ein auf dem konfigurierten
 * Basis-Image aufbauendes eigenes. Die Datei wird immer zuerst geprüft; existiert der Tag danach schon, wird nicht
 * neu gebaut.
 */
export async function projectImage(cfg: { image: string; dataDir: string }, repo: string, io: ImageIo): Promise<string> {
  const file = await fetchDockerfile(repo, io);
  if (!file) return cfg.image;
  const baseId = (await io.docker(["image", "inspect", cfg.image, "--format", "{{.Id}}"])).trim();
  const base = baseRef(baseId);
  const plan = prepareBuild(repo, file.text, base);
  const tag = projectTag(repo, file.sha, baseId);
  const exists = await io.docker(["image", "inspect", tag]).then(() => true).catch(() => false);
  if (exists) return tag;
  if (plan.replaced) {
    io.log("image:from-ersetzt", {
      repo, alt: plan.replaced, basis: `${cfg.image} (${base})`,
      hinweis: "Festes FROM in .factory/Dockerfile durch das Basis-Image ersetzt. Bitte umstellen auf \"ARG BASE\" und danach \"FROM $BASE\" (docs/projekt-image.md).",
    });
  }
  const dir = join(cfg.dataDir, "images", repo.replace("/", "__"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Dockerfile"), plan.dockerfile);
  const args = Object.entries(plan.buildArgs).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
  await io.docker(["tag", baseId, base]);
  io.log("image:building", { repo, tag });
  await io.docker(["build", "-q", ...args, "-t", tag, dir], undefined, BUILD_TIMEOUT_MS);
  io.log("image:built", { repo, tag });
  await cleanup(cfg.image, repo, [tag, base], io);
  return tag;
}

/**
 * Nach einem erfolgreichen Bau: frühere Tags desselben Projekts (`sf-job-<repo>:*`) und ungenutzte `sf-base:*`-Tags
 * löschen. Bleiben: was ein laufender Container nutzt, das konfigurierte Standard-Image und `keep` (neues Image samt
 * Basis-Tag). Fehler sind nur Log-Einträge, der Job startet trotzdem.
 */
async function cleanup(image: string, repo: string, keep: string[], io: ImageIo): Promise<void> {
  let all: string[], running: string[];
  try {
    all = lines(await io.docker(["images", "--format", "{{.Repository}}:{{.Tag}}"]));
    running = lines(await io.docker(["ps", "--format", "{{.Image}}"]));
  } catch (e) {
    io.log("image:aufraeumen-fehler", { repo, fehler: e instanceof Error ? e.message : String(e) });
    return;
  }
  const own = `${projectRepo(repo)}:`;
  const spared = new Set([image, ...keep, ...running]);
  // docker ps nennt nur das Projekt-Image eines Containers, nicht den sf-base-Tag darunter. Die Basis-ID steht aber im
  // Tag (projectTag): Jedes laufende oder bleibende sf-job-Image behält so seinen sf-base-Tag.
  const removable = (t: string) => (t.startsWith(own) || t.startsWith("sf-base:")) && !spared.has(t);
  for (const t of [...all, ...running]) {
    const m = /^sf-job-[^:]*:[0-9a-f]{12}-([0-9a-f]{12})(-|$)/.exec(t);
    if (m && !removable(t)) spared.add(`sf-base:${m[1]}`);
  }
  for (const t of all) {
    if (!removable(t)) continue;
    try {
      await io.docker(["rmi", t]);
      io.log("image:geloescht", { repo, tag: t });
    } catch (e) {
      io.log("image:aufraeumen-fehler", { repo, tag: t, fehler: e instanceof Error ? e.message : String(e) });
    }
  }
}

const lines = (out: string) => out.split("\n").map((l) => l.trim()).filter(Boolean);
