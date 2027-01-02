// Vergleichsbaustein für #190. Die Indizes beziehen sich auf protocolLocations im selben
// Originalpatch. Nur vollständige, unabhängig vom Modell gelesene Dateistände übergeben.
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { protocolLocations } from "./protocol.ts";

import type { PythonFiles } from "./python-patch.ts";
const limit = 4 * 1024 * 1024;
const args = ["-I", "-S", "-B", fileURLToPath(new URL("./python_key.py", import.meta.url))];
const options = { timeout: 3000, killSignal: "SIGKILL" as const, maxBuffer: 4096, encoding: "utf8" as const, env: {}, cwd: "/" };
function request(patch: string, secrets: string[], files: PythonFiles, active: boolean) {
  if (Buffer.byteLength(patch) > limit || !files.size || files.size > 100) return;
  const { matches, overflow } = protocolLocations(patch, secrets, 51);
  if (overflow || matches.length > 50 || matches.some(m => m.pattern === "KNOWN_SECRET")) return;
  const keys = matches.filter(m => m.pattern === "KEYED_VALUE").sort((a, b) => a.index - b.index);
  if (!keys.length) return;
  const targets = [];
  let line = 0, start = 0;
  for (const { index } of keys) {
    let lf;
    while ((lf = patch.indexOf("\n", start)) >= 0 && lf < index) { start = lf + 1; line++; }
    if (index > start) targets.push({ line, column: Buffer.byteLength(patch.slice(start + 1, index)), index });
  }
  let size = Buffer.byteLength(patch);
  for (const [path, { old, next }] of files) {
    size += Buffer.byteLength(path) + Buffer.byteLength(old ?? "") + Buffer.byteLength(next ?? "");
    if (size > limit) return;
  }
  return { input: JSON.stringify({ patch, active, files: Object.fromEntries(files), targets }), keys };
}

function positions(output: string, keys: {index: number}[]): number[] {
  try {
    const ids: unknown = JSON.parse(output);
    if (!Array.isArray(ids) || !ids.every(id => keys.some(k => k.index === id))) return [];
    return [...new Set<number>(ids)].sort((a,b) => a-b);
  } catch { return []; }
}

/** Nur Quarantänesichtung. Lambdas und lokale Funktionsverweise können Literale enthalten. */
export function pythonKeyCandidates(patch: string, secrets: string[], files: PythonFiles): number[] {
  const data = request(patch, secrets, files, false);
  if (!data) return [];
  const run = spawnSync("/usr/bin/python3", args, { ...options, input: data.input, stdio: ["pipe", "pipe", "ignore"] });
  return run.status === 0 && !run.error ? positions(run.stdout, data.keys) : [];
}

export async function provenPythonKeys(patch: string, secrets: string[], files: PythonFiles): Promise<number[]> {
  const data = request(patch, secrets, files, true);
  if (!data) return [];
  return new Promise(resolve => {
    const child = execFile("/usr/bin/python3", args, options, (err, out) => resolve(err ? [] : positions(out, data.keys)));
    child.stdin?.on("error", () => resolve([]));
    child.stdin?.end(data.input);
  });
}
