// Der Host vermittelt nur Binärströme. Kein Docker-Socket im Job, keine
// Auswertung von Pfaden, Argumenten oder Testausgaben auf dem Host.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
const execute = promisify(execFile);

export const hvTmp = ["--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777"];

export function offlineArgs(image: string, uid: number, limits: string[], deadline: string) {
  return [
    "run", "--rm", "-i", "--network", "none", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--user", String(uid), ...hvTmp, ...limits, "-e", `FACTORY_DEADLINE=${deadline}`,
    "-e", "REPO=Budricks/hausverwaltung", "--entrypoint", "/usr/local/bin/factory-hv-offline", image,
  ];
}

export async function serveHvTests(id: string, uid: number, args: string[], deadline: number) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("invalid-job-id");
  const job = ["exec", "--user", String(uid), id, "/usr/local/bin/factory-hv-bridge"];
  const remaining = () => Math.max(1, deadline - Date.now());
  while (Date.now() < deadline) {
    // Der Warteprozess endet mit dem Job. Keine Wiederanbindung über einen
    // wiederverwendbaren Containernamen.
    try {
      await execute("docker", [...job, "wait"], {timeout: remaining(), maxBuffer: 128});
    } catch {
      // Bei laufendem Job den Client wecken. Nach einem normalen Job-Ende
      // existiert kein Empfänger mehr.
      await execute("docker", [...job, "stopped"], {timeout: 5000, maxBuffer: 128}).catch(() => {});
      return;
    }
    const signal = AbortSignal.timeout(remaining());
    const source = spawn("docker", [...job, "send"], {signal, stdio: ["ignore", "pipe", "ignore"]});
    const test = spawn("docker", args, {signal, stdio: ["pipe", "pipe", "ignore"]});
    const result = spawn("docker", ["exec", "-i", ...job.slice(1), "receive"],
      {signal, stdio: ["pipe", "ignore", "ignore"]});
    const exits = [source, test, result].map(child => new Promise<boolean>(resolve => {
      child.once("error", () => resolve(false));
      child.once("close", code => resolve(code === 0));
    }));
    const streams = [pipeline(source.stdout, test.stdin), pipeline(test.stdout, result.stdin)];
    const outcomes = await Promise.allSettled([...exits, ...streams]);
    const ok = outcomes.every(r => r.status === "fulfilled" && r.value !== false);
    await execute("docker", [...job, ok ? "done" : "failed"], {timeout: remaining(), maxBuffer: 128});
  }
}
