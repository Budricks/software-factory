// Vergleichsbaustein für #190. Die Indizes beziehen sich auf protocolLocations im selben
// Originalpatch. Nur vollständige, unabhängig vom Modell gelesene Dateistände übergeben.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { protocolLocations } from "./protocol.ts";

type Versions = { old: string | null; next: string | null };
const limit = 4 * 1024 * 1024;
export function pythonKeyCandidates(patch: string, secrets: string[], files: ReadonlyMap<string, Versions>): number[] {
  if (Buffer.byteLength(patch) > limit || !files.size || files.size > 100) return [];
  const { matches, overflow } = protocolLocations(patch, secrets, 51);
  if (overflow || matches.length > 50 || matches.some(m => m.pattern === "KNOWN_SECRET")) return [];
  const keys = matches.filter(m => m.pattern === "KEYED_VALUE").sort((a, b) => a.index - b.index);
  if (!keys.length) return [];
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
    if (size > limit) return [];
  }
  const script = fileURLToPath(new URL("./python_key.py", import.meta.url));
  const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", script], {
    input: JSON.stringify({ patch, files: Object.fromEntries(files), targets }), timeout: 3000, killSignal: "SIGKILL",
    maxBuffer: 4096, stdio: ["pipe", "pipe", "ignore"], encoding: "utf8", env: {}, cwd: "/",
  });
  if (run.status !== 0 || run.error) return [];
  try {
    const ids: unknown = JSON.parse(run.stdout);
    if (!Array.isArray(ids) || !ids.every(id => keys.some(k => k.index === id))) return [];
    return [...new Set<number>(ids)].sort((a,b) => a-b);
  } catch { return []; }
}
