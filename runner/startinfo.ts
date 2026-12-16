// Startangaben des Runners für die Zeile `runner:started`: welcher Code geladen ist, mit welchem Job-Image die Jobs starten
// und welche Parallelität je Repo gilt. Läuft genau einmal beim Start. git und docker kommen von außen (im Test gefälscht).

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
type ImageInfo = Pick<StartInfo, "imageId" | "imageInfoError">;

/** Streng lesend: `status` frischt sonst nebenbei den Index auf und nimmt dafür die Index-Sperre */
const GIT_READ = ["--no-optional-locks", "-C"];

async function codeInfo(codeDir: string, git: StartInfoIo["git"]): Promise<CodeInfo> {
  try {
    const head = (await git([...GIT_READ, codeDir, "rev-parse", "HEAD"])).trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw new Error("rev-parse HEAD lieferte keine Commit-SHA");
    const status = await git([...GIT_READ, codeDir, "status", "--porcelain"]);
    return { codeCommit: head, codeDirty: status.trim() !== "" };
  } catch (e) {
    return { codeCommit: null, codeDirty: null, codeInfoError: reason(e) };
  }
}

async function imageInfo(image: string | undefined, docker: StartInfoIo["docker"]): Promise<ImageInfo> {
  try {
    if (!image) throw new Error("kein Image in der Config");
    const id = (await docker(["image", "inspect", "--format", "{{.Id}}", image])).trim();
    if (!id) throw new Error("docker image inspect lieferte keine ID");
    return { imageId: id };
  } catch (e) {
    return { imageId: null, imageInfoError: reason(e) };
  }
}

/** Liest Commit und Änderungsstand des Checkouts `codeDir` (nur lesend, ohne Netz) und die Image-ID von `cfg.image`.
 * Beide Teile scheitern unabhängig voneinander. Wirft nie. */
export async function startInfo(cfg: StartInfoConfig, codeDir: string, io: StartInfoIo): Promise<StartInfo> {
  const maxParallelPerRepo = typeof cfg.maxParallelPerRepo === "number" ? cfg.maxParallelPerRepo : null;
  const [code, image] = await Promise.all([codeInfo(codeDir, io.git), imageInfo(cfg.image, io.docker)]);
  return { ...code, ...image, maxParallelPerRepo };
}
