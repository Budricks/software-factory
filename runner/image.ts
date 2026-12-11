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

/** Was gebaut wird: der Dockerfile-Text und die Build-Argumente. */
export type BuildPlan = { dockerfile: string; buildArgs: Record<string, string> };

/**
 * Bereitet den Bau eines Projekt-Images vor (rein, ohne Docker): Die Basis kommt als Build-Argument BASE
 * (Image-ID des konfigurierten Basis-Images). Ein Dockerfile mit `ARG BASE` und `FROM $BASE` bleibt unverändert.
 */
export function prepareBuild(dockerfile: string, baseId: string): BuildPlan {
  return { dockerfile, buildArgs: { BASE: baseId } };
}

/** Tag eines Projekt-Images: gebunden an Repo, Dockerfile-SHA und Basis-ID. */
export function projectTag(repo: string, dockerfileSha: string, baseId: string): string {
  const base = baseId.replace("sha256:", "").slice(0, 12);
  return `sf-job-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}:${dockerfileSha.slice(0, 12)}-${base}`;
}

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
  const plan = prepareBuild(Buffer.from(file.content, "base64").toString("utf8"), baseId);
  const dir = join(cfg.dataDir, "images", repo.replace("/", "__"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Dockerfile"), plan.dockerfile);
  const args = Object.entries(plan.buildArgs).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
  io.log("image:building", { repo, tag });
  await io.docker(["build", "-q", ...args, "-t", tag, dir], undefined, BUILD_TIMEOUT_MS);
  io.log("image:built", { repo, tag });
  return tag;
}
