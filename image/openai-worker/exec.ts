// Ausführungsschicht für Werkzeug-Unterprozesse.
// Jeder Befehl läuft mit explizit aufgebauter Umgebung (nichts wird implizit vom Arbeiter geerbt) und optional
// hinter einem Drop-Wrapper-Präfix (z. B. `setpriv --reuid=pwuser --regid=pwuser --init-groups --no-new-privs`, #9).
// Die Schicht ist injizierbar (`CommandExecutor`), damit Tests und #9 sie ersetzen bzw. prüfen können.

import { spawn } from "node:child_process";

export type CommandSpec = {
  argv: string[];              // Programm + Argumente (ohne Wrapper)
  cwd: string;
  env: Record<string, string>; // vollständige Umgebung des Unterprozesses
  signal?: AbortSignal;       // externer Abbruch, beendet dieselbe Prozessgruppe
  timeoutMs: number;
  maxOutputBytes: number;      // Speichergrenze beim Einsammeln (die Kürzung für das Modell passiert später)
};
export type CommandResult = { exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean };
export type CommandExecutor = (spec: CommandSpec) => Promise<CommandResult>;

/** Namen, die nie in eine Werkzeug-Umgebung gelangen, egal was konfiguriert ist. */
const FORBIDDEN_ENV = /^(OPENAI_.*KEY.*|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|RUNPOD_.*|SELFHOSTED_.*)$/i;

/**
 * Baut die Umgebung für Werkzeuge: feste Grundwerte + ausdrücklich freigegebene Namen aus `source`.
 * Schlüssel-Namen werden immer verworfen.
 */
export function buildToolEnv(source: NodeJS.ProcessEnv, passNames: string[] = [], fixed: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const n of ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "USER", "TERM", ...passNames]) {
    const v = source[n];
    if (v !== undefined && !FORBIDDEN_ENV.test(n)) env[n] = v;
  }
  for (const [k, v] of Object.entries(fixed)) if (!FORBIDDEN_ENV.test(k)) env[k] = v;
  if (!env.PATH) env.PATH = "/usr/local/bin:/usr/bin:/bin";
  return env;
}

/** Standard-Executor: `spawn` ohne Shell-Interpolation, eigene Prozessgruppe, Abbruch der ganzen Gruppe bei Zeitüberschreitung. */
export function createExecutor(wrapperPrefix: string[] = []): CommandExecutor {
  return (spec) => new Promise((resolve) => {
    if (spec.signal?.aborted) {
      resolve({ exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false });
      return;
    }
    const argv = [...wrapperPrefix, ...spec.argv];
    let stdout = "", stderr = "", timedOut = false, settled = false;
    const cap = (cur: string, chunk: Buffer) => cur.length >= spec.maxOutputBytes ? cur : cur + chunk.toString("utf8").slice(0, spec.maxOutputBytes - cur.length);
    const child = spawn(argv[0], argv.slice(1), {
      cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (r: CommandResult) => { if (!settled) { settled = true; clearTimeout(timer); spec.signal?.removeEventListener("abort", killGroup); resolve(r); } };
    const killGroup = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, spec.timeoutMs);
    spec.signal?.addEventListener("abort", killGroup, { once: true });
    child.stdout.on("data", (c: Buffer) => { stdout = cap(stdout, c); });
    child.stderr.on("data", (c: Buffer) => { stderr = cap(stderr, c); });
    child.on("error", (e) => finish({ exitCode: null, signal: null, stdout, stderr: stderr + String(e), timedOut }));
    child.on("close", (code, signal) => {
      // Hintergrundprozesse des Werkzeugs nicht weiterlaufen lassen
      killGroup();
      finish({ exitCode: code, signal: signal ?? null, stdout, stderr, timedOut });
    });
  });
}
