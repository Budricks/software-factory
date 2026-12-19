// Startangaben des Runners für die Zeile `runner:started`: welcher Code geladen ist, mit welchem Job-Image die Jobs starten
// (samt dessen Bau-Commit) und welche Parallelität je Repo gilt. Läuft genau einmal beim Start. git und docker kommen
// von außen (im Test gefälscht); nur den Pfad des Checkouts löst das Modul selbst auf (realpath).

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { redactPatterns } from "./protocol.ts";

/** Aufrufe, die die Startangaben brauchen. Fehler kommen als geworfener Error mit Meldung. */
export type StartInfoIo = {
  git: (args: string[]) => Promise<string>;
  docker: (args: string[]) => Promise<string>;
};

/** Was aus der Config in die Startangaben geht */
export type StartInfoConfig = { image?: string; maxParallelPerRepo?: number };

export type StartInfo = {
  /** Volle SHA des eigenen Checkouts, null wenn nicht lesbar */
  codeCommit: string | null;
  /** Ungespeicherte Änderungen im Checkout, null wenn nicht lesbar */
  codeDirty: boolean | null;
  /** Kurzer Grund, warum codeCommit/codeDirty fehlen (ohne Pfade und Zugangsdaten) */
  codeInfoError?: string;
  /** Image-ID von `cfg.image` laut `docker image inspect`, null wenn nicht lesbar */
  imageId: string | null;
  /** Kurzer Grund, warum imageId fehlt (ohne Pfade und Zugangsdaten) */
  imageInfoError?: string;
  /** Label `org.opencontainers.image.revision` von `cfg.image` (Bau-Commit, `unbekannt` ohne Build-Argument),
   * null wenn das Image oder das Label nicht lesbar ist */
  imageRevision: string | null;
  maxParallelPerRepo: number | null;
};

/** Kürzt eine Fehlermeldung auf eine Zeile ohne URLs und Pfade; Zugangsdaten schwärzen die gemeinsamen Muster
 * (`redactPatterns`, protocol.ts). */
function shortReason(message: string): string {
  const line = message.split("\n").map((l) => l.trim()).find((l) => l) ?? "";
  const cleaned = redactPatterns(line)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\S*@\S+/g, "<…>")
    .replace(/(^|[\s'"(=:])(?:~|\.{0,2})\/[^\s'"]*/g, "$1<pfad>")
    // Strenger als die gemeinsamen Muster: auch gekürzte Token (die verlangen Mindestlängen)
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)\S+/g, "<…>");
  const s = cleaned || "unbekannter Fehler";
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

const reason = (e: unknown) => shortReason(e instanceof Error ? e.message : String(e));

type CodeInfo = Pick<StartInfo, "codeCommit" | "codeDirty" | "codeInfoError">;
type ImageInfo = Pick<StartInfo, "imageId" | "imageInfoError" | "imageRevision">;

const REVISION_LABEL = "org.opencontainers.image.revision";
/** Eine Abfrage für ID und Label; ID und Commit-SHA enthalten kein Leerzeichen, der Rest der Zeile ist das Label.
 * `with` hält die Abfrage auch bei einem Image ganz ohne Labels fehlerfrei (dann bleibt die ID lesbar). */
const IMAGE_FORMAT = `{{.Id}} {{with .Config.Labels}}{{index . "${REVISION_LABEL}"}}{{end}}`;

/** Streng lesend: `status` frischt sonst nebenbei den Index auf und nimmt dafür die Index-Sperre.
 * `safe.directory` gilt nur für diesen Aufruf und genau diesen einen Pfad (nie `*`, kein `git config`): Läuft der Runner
 * als root und gehört der Checkout einem anderen Nutzer, verweigert git sonst das Lesen („dubious ownership“). git erkennt
 * den Eintrag nur für die Repo-Wurzel an, darum muss `repoRoot` absolut, normalisiert und ohne Symlink sein. */
const gitRead = (repoRoot: string, ...args: string[]) =>
  ["-c", `safe.directory=${repoRoot}`, "--no-optional-locks", "-C", repoRoot, ...args];

async function codeInfo(codeRoot: string, git: StartInfoIo["git"]): Promise<CodeInfo> {
  // Echter Pfad: git vergleicht safe.directory mit dem aufgelösten Pfad, ein Symlink-Pfad würde nicht greifen.
  // Gibt es den Ordner nicht, scheitert gleich git mit seinem eigenen Grund.
  let repoRoot: string;
  try { repoRoot = realpathSync(codeRoot); } catch { repoRoot = resolve(codeRoot); }
  try {
    const head = (await git(gitRead(repoRoot, "rev-parse", "HEAD"))).trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw new Error("rev-parse HEAD lieferte keine Commit-SHA");
    const status = await git(gitRead(repoRoot, "status", "--porcelain"));
    return { codeCommit: head, codeDirty: status.trim() !== "" };
  } catch (e) {
    return { codeCommit: null, codeDirty: null, codeInfoError: reason(e) };
  }
}

async function imageInfo(image: string | undefined, docker: StartInfoIo["docker"]): Promise<ImageInfo> {
  try {
    if (!image) throw new Error("kein Image in der Config");
    const out = (await docker(["image", "inspect", "--format", IMAGE_FORMAT, image])).trim();
    const space = out.search(/\s/);
    const id = space < 0 ? out : out.slice(0, space);
    if (!id) throw new Error("docker image inspect lieferte keine ID");
    // Fehlendes Label: docker schreibt nichts oder `<no value>`
    const label = space < 0 ? "" : out.slice(space).trim();
    return { imageId: id, imageRevision: label && label !== "<no value>" ? label : null };
  } catch (e) {
    return { imageId: null, imageRevision: null, imageInfoError: reason(e) };
  }
}

/** Wert, der keinen Stand nennt: Image ohne Build-Argument, fehlendes Label oder nicht lesbar */
const unknownRevision = (v: string | null) => v === null || v === "" || v === "unbekannt" || v === "<no value>";

/** Inhalt der Zeile `runner:warning`, wenn Job-Image und Runner-Code aus verschiedenen bekannten Ständen stammen, sonst
 * null. Nur Hinweis: Der Start läuft in jedem Fall weiter. */
export function revisionWarning(info: Pick<StartInfo, "codeCommit" | "imageRevision">):
  { warning: string; codeCommit: string; imageRevision: string } | null {
  const { codeCommit, imageRevision } = info;
  if (unknownRevision(codeCommit) || unknownRevision(imageRevision) || codeCommit === imageRevision) return null;
  return { warning: "Job-Image stammt aus einem anderen Stand als der Runner-Code", codeCommit: codeCommit!, imageRevision: imageRevision! };
}

/** Liest Commit und Änderungsstand des Checkouts mit der Repo-Wurzel `codeRoot` (nur lesend, ohne Netz) sowie Image-ID und Revisions-Label von `cfg.image`.
 * Beide Teile scheitern unabhängig voneinander. Wirft nie. */
export async function startInfo(cfg: StartInfoConfig, codeRoot: string, io: StartInfoIo): Promise<StartInfo> {
  const maxParallelPerRepo = typeof cfg.maxParallelPerRepo === "number" ? cfg.maxParallelPerRepo : null;
  const [code, image] = await Promise.all([codeInfo(codeRoot, io.git), imageInfo(cfg.image, io.docker)]);
  return { ...code, ...image, maxParallelPerRepo };
}
