// Ein Programm samt Kindprozessen starten, zeilenweise auslesen und sicher beenden (#170).
// Bewusst über node:child_process: läuft gleich unter Bun und node, und `detached` gibt dem Aufruf eine eigene Prozessgruppe.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";

const MAX_LINE = 16_000_000;
const STDERR_TAIL = 64_000;
/** So lange wird nach dem Prozessende noch auf den Rest der Ausgabe gewartet. */
const DRAIN_MS = 2_000;

export type ProcessCommand = { cmd: string[]; cwd: string; env: Record<string, string> };
export type ProcessEnd = {
  code: number | null;
  /** Startfehler (z. B. ENOENT); der Prozess lief dann nie */
  spawnError: string | null;
  stderrTail: string;
  /** false, wenn sich ein Prozess beim Abbruch nicht beenden ließ (z. B. fehlende Rechte) */
  stopped: boolean;
};

type Proc = { pid: number; ppid: number; start: string };

/** Prozessliste; leer, wenn `ps` fehlt. Die Startzeit schützt vor inzwischen neu vergebenen Nummern. */
function processes(): Proc[] {
  const out = spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart="], { encoding: "utf8", timeout: 3_000, maxBuffer: 16_000_000 }).stdout ?? "";
  return [...out.matchAll(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3] }));
}

/**
 * Startet `command`, übergibt `input` per stdin (Text oder offener Dateigriff) und liefert jede stdout-Zeile an `onLine` (null: Zeile zu lang). Bricht `signal` ab,
 * bekommt die Prozessgruppe SIGTERM (Codex räumt damit selbst auf) und nach `graceMs` alles Übrige SIGKILL. Codex startet
 * Befehle in eigenen Sitzungen, die Gruppe allein genügt deshalb nicht: Zusätzlich zählen alle Nachfahren laut Prozessliste.
 * Wirft nie. `command.env` ist die vollständige Umgebung, vom Runner wird nichts geerbt.
 */
export function runProcess(command: ProcessCommand, o: { input: string | number; signal: AbortSignal; graceMs: number; onLine: (line: string | null) => void }): Promise<ProcessEnd> {
  return new Promise((resolve) => {
    const end: ProcessEnd = { code: null, spawnError: null, stderrTail: "", stopped: true };
    const failed = (e: unknown) => ({ ...end, spawnError: (e as NodeJS.ErrnoException)?.code ?? "unbekannt" });
    let child: ChildProcess;
    try {
      child = spawn(command.cmd[0], command.cmd.slice(1), { cwd: command.cwd, env: command.env, stdio: [typeof o.input === "number" ? o.input : "pipe", "pipe", "pipe"], detached: true });
    } catch (e) { resolve(failed(e)); return; }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let known: Proc[] = [];
    let settled = false, exited = false;

    const send = (pid: number, sig: NodeJS.Signals) => {
      try { process.kill(pid, sig); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") end.stopped = false; }
    };
    // Fehler der Gruppe zählen nicht: Der Startprozess steht auch einzeln in der Prozessliste, und macOS meldet EPERM für Zombies
    const sendGroup = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch {} };
    /** Bekannte Prozesse, die noch laufen, samt inzwischen hinzugekommenen Nachfahren */
    const track = () => {
      const now = processes();
      const found = new Map<number, Proc>();
      for (const p of now) if ((p.pid === child.pid && !exited) || known.some((k) => k.pid === p.pid && k.start === p.start)) found.set(p.pid, p);
      for (let size = -1; size !== found.size;) {
        size = found.size;
        for (const p of now) if (found.has(p.ppid)) found.set(p.pid, p);
      }
      known = [...found.values()];
    };
    const killAll = () => {
      track();
      sendGroup("SIGKILL");
      for (const p of known) send(p.pid, "SIGKILL");
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal.removeEventListener("abort", stop);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (rest !== "" || tooLong) emit();
      resolve(end);
    };
    function stop() {
      if (child.pid === undefined || exited || settled) return;
      track();
      sendGroup("SIGTERM");
      clearTimeout(timer);
      timer = setTimeout(() => {
        killAll();
        timer = setTimeout(() => { end.stopped = false; finish(); }, Math.max(o.graceMs, DRAIN_MS)); // selbst SIGKILL blieb ohne Wirkung
      }, o.graceMs);
    }

    let rest = "", tooLong = false;
    const emit = () => { o.onLine(tooLong ? null : rest); rest = ""; tooLong = false; };
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = chunk.split("\n");
      parts.forEach((part, i) => {
        if (tooLong || rest.length + part.length > MAX_LINE) { tooLong = true; rest = ""; } else rest += part;
        if (i < parts.length - 1) emit();
      });
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { end.stderrTail = (end.stderrTail + chunk).slice(-STDERR_TAIL); });
    for (const s of [child.stdin, child.stdout, child.stderr]) s?.on("error", () => {}); // z. B. EPIPE, wenn Codex sofort endet

    child.on("error", (e) => { if (child.pid === undefined) { Object.assign(end, failed(e)); finish(); } });
    child.on("exit", (code) => {
      exited = true;
      end.code = code;
      if (settled) return;
      clearTimeout(timer);
      // Übrig gebliebene Kinder beenden: nach einem Abbruch alle bekannten, sonst den Rest der Prozessgruppe
      if (o.signal.aborted) killAll(); else sendGroup("SIGKILL");
      timer = setTimeout(finish, DRAIN_MS);
    });
    child.on("close", finish);

    if (typeof o.input === "string") child.stdin!.end(o.input);
    o.signal.addEventListener("abort", stop, { once: true });
    if (o.signal.aborted) stop();
  });
}
