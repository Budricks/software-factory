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

/** Zerlegt ein Dockerfile in Anweisungen: Parser-Direktiven, Kommentare, Fortsetzungszeilen und Heredocs beachtet. */
function instructions(lines: string[]): Instruction[] {
  let escape = "\\";
  let i = 0;
  // Parser-Direktiven (`# syntax=…`, `# escape=…`) stehen nur ganz oben, vor jeder anderen Zeile
  for (; i < lines.length; i++) {
    const m = /^\s*#\s*([a-zA-Z]+)\s*=\s*(\S+)\s*$/.exec(lines[i]);
    if (!m) break;
    if (m[1].toLowerCase() === "escape") escape = m[2];
  }
  const skippable = (line: string) => /^\s*(#|$)/.test(line);
  const result: Instruction[] = [];
  while (i < lines.length) {
    if (skippable(lines[i])) { i++; continue; }
    const first = i;
    let text = lines[i];
    // Fortsetzungszeilen: Kommentare und Leerzeilen dazwischen zählen nicht
    while (text.trimEnd().endsWith(escape)) {
      text = text.trimEnd().slice(0, -escape.length);
      i++;
      while (i < lines.length && skippable(lines[i])) i++;
      if (i >= lines.length) { i--; break; }
      text += " " + lines[i];
    }
    i++;
    const m = /^\s*(\S+)\s*([\s\S]*)$/.exec(text)!;
    const keyword = m[1].toUpperCase();
    const args = m[2].trim();
    // Heredocs (`RUN <<EOF … EOF`): deren Inhalt ist keine Anweisung, auch wenn dort „FROM“ steht
    if (["RUN", "COPY", "ADD"].includes(keyword)) {
      for (const h of args.matchAll(/<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g)) {
        while (i < lines.length && lines[i].trim() !== h[2]) i++;
        i++;
      }
    }
    result.push({ keyword, args, first, last: Math.min(i, lines.length) - 1 });
  }
  return result;
}

/** Fehler, wenn das Projekt-Dockerfile nicht eindeutig auf das Basis-Image gebracht werden kann. */
function rejected(repo: string, reason: string): Error {
  return new Error(`Projekt-Image für ${repo} abgelehnt: .factory/Dockerfile ${reason}. ` +
    `Erwartet wird ein einstufiges Dockerfile, das mit "ARG BASE" und danach "FROM $BASE" beginnt ` +
    `(der Runner setzt BASE auf das konfigurierte Basis-Image). Es wurde nichts gebaut, der Job startet nicht.`);
}

/**
 * Bereitet den Bau eines Projekt-Images vor (rein, ohne Docker). Die Basis kommt als Build-Argument BASE.
 * - `ARG BASE` vor `FROM $BASE` / `FROM ${BASE}`: unverändert.
 * - Genau ein `FROM` mit anderem Image (einstufig): wird auf `base` umgeschrieben, `replaced` nennt das alte Image.
 * - Mehrere `FROM`, kein `FROM` oder unlesbar: Fehler mit klarer Meldung, kein Bau.
 */
export function prepareBuild(repo: string, dockerfile: string, base: string): BuildPlan {
  const buildArgs = { BASE: base };
  if (dockerfile.includes("\0") || dockerfile.includes("\uFFFD")) throw rejected(repo, "ist keine lesbare Textdatei");
  const lines = dockerfile.split("\n");
  const all = instructions(lines.map((l) => l.replace(/\r$/, "")));
  const froms = all.filter((x) => x.keyword === "FROM");
  if (froms.length === 0) throw rejected(repo, "hat keine FROM-Zeile");
  if (froms.length > 1) throw rejected(repo, `hat ${froms.length} FROM-Zeilen (mehrstufig)`);
  const from = froms[0];
  const words = from.args.split(/\s+/).filter((w) => w && !w.startsWith("--"));
  const [image, as, stage] = words;
  const stageOk = words.length === 1 || (words.length === 3 && as.toLowerCase() === "as");
  if (!image || !stageOk) throw rejected(repo, `hat eine nicht lesbare FROM-Zeile ("FROM ${from.args}")`);

  const argBase = all.slice(0, all.indexOf(from))
    .some((x) => x.keyword === "ARG" && x.args.split(/\s+/).some((a) => a.split("=")[0] === "BASE"));
  if (argBase && /^\$(BASE|\{BASE(:[-+][^}]*)?\})$/.test(image)) return { dockerfile, buildArgs };

  // Festes (oder ohne ARG BASE nicht gesetztes) Basis-Image: die FROM-Anweisung durch die Basis ersetzen.
  // --platform entfällt: Die Plattform ist die des konfigurierten Basis-Images.
  const cr = lines[from.first].endsWith("\r") ? "\r" : "";
  const replacement = `FROM ${base}${stage ? ` AS ${stage}` : ""}${cr}`;
  const rewritten = [...lines.slice(0, from.first), replacement, ...lines.slice(from.last + 1)].join("\n");
  return { dockerfile: rewritten, buildArgs, replaced: image };
}

/** Tag eines Projekt-Images: gebunden an Repo, Dockerfile-SHA und Basis-ID. */
export function projectTag(repo: string, dockerfileSha: string, baseId: string): string {
  return `sf-job-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}:${dockerfileSha.slice(0, 12)}-${shortId(baseId)}`;
}

/** Die ersten 12 Zeichen einer Image-ID, ohne `sha256:`. */
const shortId = (id: string) => id.replace("sha256:", "").slice(0, 12);

/**
 * Lokaler Tag für genau die geprüfte Basis-ID. BuildKit nimmt `FROM sha256:<id>` nicht zuverlässig an (liest es als
 * Repo „sha256“ oder versucht zu ziehen); ein eigener Tag auf die ID bindet den Bau trotzdem an genau dieses Image.
 */
export const baseRef = (baseId: string) => `sf-base:${shortId(baseId)}`;

/**
 * Job-Image für ein Repo: Standard-Image oder, falls das Repo .factory/Dockerfile hat, ein auf dem konfigurierten
 * Basis-Image aufbauendes eigenes. Existiert der Tag schon, wird nicht neu gebaut.
 */
export async function projectImage(cfg: { image: string; dataDir: string }, repo: string, io: ImageIo): Promise<string> {
  let file: { sha: string; content: string };
  try { file = JSON.parse(await io.gh(["api", `repos/${repo}/contents/.factory/Dockerfile`])); } catch { return cfg.image; }
  const baseId = (await io.docker(["image", "inspect", cfg.image, "--format", "{{.Id}}"])).trim();
  const tag = projectTag(repo, file.sha, baseId);
  const exists = await io.docker(["image", "inspect", tag]).then(() => true).catch(() => false);
  if (exists) return tag;
  const base = baseRef(baseId);
  const plan = prepareBuild(repo, Buffer.from(file.content ?? "", "base64").toString("utf8"), base);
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
  return tag;
}
