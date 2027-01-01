// Ein Programm samt Kindprozessen starten, zeilenweise auslesen und sicher beenden (#170).
// Bewusst über node:child_process: läuft gleich unter Bun und node, und `detached` gibt dem Aufruf eine eigene Prozessgruppe.

import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";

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

/** Abstand, in dem ein laufendes Programm seine Nachfahren erfasst. Kurze Aufrufe kommen so ganz ohne `ps` aus. */
const TRACK_MS = 1_000;

/** Ein Prozess, eindeutig über Nummer und Startzeit: Nummern werden wieder vergeben, die Nummer allein genügt nicht. */
export type ProcessId = { pid: number; start: string };
export function parseProcessId(value?: string): ProcessId | null {
  try {
    const p = JSON.parse(value ?? "null");
    return Number.isSafeInteger(p?.pid) && p.pid > 0 && typeof p.start === "string" &&
      Number.isFinite(Date.parse(p.start + " UTC")) ? { pid: p.pid, start: p.start } : null;
  } catch { return null; }
}
type Listed = ProcessId & { ppid: number; pgid: number; args: string };

/** Aufruf der Prozessliste. Feste Sprache und Zeitzone, damit Startzeiten über Runner-Neustarts vergleichbar bleiben. */
const psCall = (args: boolean) => ["-A", ...(args ? ["-ww"] : []), ...["pid=", "ppid=", "pgid=", "stat=", "lstart=", ...(args ? ["args="] : [])].flatMap((c) => ["-o", c])];
const psOptions = () => ({ encoding: "utf8" as const, timeout: 5_000, maxBuffer: 64_000_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
/** Laufende Prozesse; leer, wenn `ps` fehlt oder die Ausgabe unvollständig ist (der eigene Prozess steht immer darin). */
function parseList(out: string | null): Listed[] {
  const all = [...(out ?? "").matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})[^\S\n]?(.*)$/gm)]
    .filter((m) => !m[4].startsWith("Z")) // beendet, nur noch nicht abgeholt
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[5], args: m[6] }));
  return all.some((p) => p.pid === process.pid) ? all : [];
}
const listAll = (args = false): Listed[] => parseList(spawnSync("ps", psCall(args), psOptions()).stdout);

/** Linux rechnet die Startzeit bei jedem Aufruf neu aus, sie schwankt dabei um eine Sekunde. */
const sameProcess = (a: ProcessId, b: ProcessId) => a.pid === b.pid && Math.abs(Date.parse(`${a.start} UTC`) - Date.parse(`${b.start} UTC`)) <= 2_000;

/** Prozesse aus `now`, auf die `own` zutrifft, samt Nachfahren und Prozessgruppen, deren Anführer dazugehört. Nie der Runner selbst. */
function family(now: Listed[], own: (p: Listed) => boolean): Listed[] {
  const found = new Set<number>();
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const p of now) if (p.pid !== process.pid && p.pid > 1 && (own(p) || found.has(p.ppid) || found.has(p.pgid))) found.add(p.pid);
  }
  return now.filter((p) => found.has(p.pid));
}

/**
 * Startet `command`, übergibt `input` per stdin (Text oder offener Dateigriff) und liefert stdout wahlweise als
 * unveränderte Bytes oder zeilenweise an `onLine` (null: Zeile zu lang). Bricht `signal` ab,
 * bekommt die Prozessgruppe SIGTERM (Codex räumt damit selbst auf) und nach `graceMs` alles Übrige SIGKILL. Codex startet
 * Befehle in eigenen Sitzungen, die Gruppe allein genügt deshalb nicht: Zusätzlich zählen alle Nachfahren laut Prozessliste. Sie wird schon
 * während des Laufs alle `trackMs` gelesen: Endet ein Elternprozess, ist sein Kind danach nur noch an Nummer und Startzeit zu erkennen.
 * Auch nach regulärem Ende werden übrige Nachfahren beendet. Unentdeckt bleibt nur, wessen Elternprozess zwischen zwei Lesungen kam und ging.
 * Wirft nie. `command.env` ist die vollständige Umgebung, vom Runner wird nichts geerbt.
 */
export function runProcess(command: ProcessCommand, o: {
  input: string | number; signal: AbortSignal; graceMs: number; trackMs?: number;
} & ({ onLine: (line: string | null) => void } | { onBytes: (chunk: Uint8Array) => void })): Promise<ProcessEnd> {
  return new Promise((resolve) => {
    const end: ProcessEnd = { code: null, spawnError: null, stderrTail: "", stopped: true };
    const failed = (e: unknown) => ({ ...end, spawnError: (e as NodeJS.ErrnoException)?.code ?? "unbekannt" });
    let child: ChildProcess;
    try {
      child = spawn(command.cmd[0], command.cmd.slice(1), { cwd: command.cwd, env: command.env, stdio: [typeof o.input === "number" ? o.input : "pipe", "pipe", "pipe"], detached: true });
    } catch (e) { resolve(failed(e)); return; }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let known: Listed[] = [];
    let settled = false, exited = false, groupKilled = false;

    // Fehler der Gruppe zählen nicht: Der Startprozess steht auch einzeln in der Prozessliste, und macOS meldet EPERM für Zombies
    const sendGroup = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch {} };
    /** Bekannte Prozesse, die noch laufen, samt inzwischen hinzugekommenen Nachfahren. Ohne lesbare Liste bleibt der letzte Stand. */
    const track = (now: Listed[]): Listed[] => {
      if (!now.length) return [];
      // Direkt nach dem Ende gehört die Gruppe noch sicher zum Lauf, danach zählen nur noch die Bekannten
      return known = family(now, (p) => (exited ? p.pgid === child.pid && !groupKilled : p.pid === child.pid) || known.some((k) => sameProcess(k, p)));
    };
    let reading = false, reads = 0;
    const tracker = setInterval(() => {
      if (reading || exited || settled) return;
      reading = true;
      const read = ++reads;
      // Nebenher statt mit spawnSync, damit der Runner nicht wartet. Hat inzwischen ein Abbruch selbst gelesen, ist diese Liste veraltet.
      execFile("ps", psCall(false), psOptions(), (e, out) => { reading = false; if (!e && read === reads && !exited && !settled) track(parseList(out)); });
    }, o.trackMs ?? TRACK_MS);
    const killAll = () => {
      // Erst lesen, dann beenden: Mit den Eltern ginge die Zuordnung ihrer Kinder verloren. Mehrfach, falls ein Prozess währenddessen noch einen weiteren startet
      for (let i = 0; i < 3; i++) {
        reads++;
        const rest = track(listAll());
        if (!groupKilled) sendGroup("SIGKILL");
        groupKilled = true;
        if (!rest.length) return;
        for (const p of rest) try { process.kill(p.pid, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") end.stopped = false; }
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(tracker);
      o.signal.removeEventListener("abort", stop);
      // Bei Ablauf der Nachlesefrist darf ein Teilpatch nie als vollständig gelten.
      if ("onBytes" in o && !child.stdout?.readableEnded) end.code = null;
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (rest !== "" || tooLong) emit();
      resolve(end);
    };
    function stop() {
      if (child.pid === undefined || exited || settled) return;
      reads++;
      track(listAll());
      sendGroup("SIGTERM");
      clearTimeout(timer);
      timer = setTimeout(() => {
        killAll();
        timer = setTimeout(() => { end.stopped = false; finish(); }, Math.max(o.graceMs, DRAIN_MS)); // selbst SIGKILL blieb ohne Wirkung
      }, o.graceMs);
    }

    let rest = "", tooLong = false;
    const emit = () => { if ("onLine" in o) o.onLine(tooLong ? null : rest); rest = ""; tooLong = false; };
    if ("onBytes" in o) child.stdout!.on("data", o.onBytes);
    else child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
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
      // Übrig gebliebene Nachfahren beenden. Wurde während eines kurzen Laufs keiner erfasst, genügt die Prozessgruppe
      if (known.length) killAll(); else sendGroup("SIGKILL");
      timer = setTimeout(finish, DRAIN_MS);
    });
    child.on("close", finish);

    if (typeof o.input === "string") child.stdin!.end(o.input);
    o.signal.addEventListener("abort", stop, { once: true });
    if (o.signal.aborted) stop();
  });
}

// ---------- Prozesse eines früheren Runners ----------

let self: ProcessId | null = null;
/** Kennung dieses Runners; null, wenn `ps` sie nicht liefert. */
export function ownProcess(): ProcessId | null {
  if (!self) { const p = listAll().find((x) => x.pid === process.pid); self = p ? { pid: p.pid, start: p.start } : null; }
  return self;
}
/** Läuft ein anderer Prozess mit genau dieser Kennung? Der eigene zählt nicht. */
export const otherProcessAlive = (id: ProcessId): boolean => id.pid !== process.pid && listAll().some((p) => sameProcess(p, id));

/** Eine unlesbare Prozessliste beweist keinen Verlust des Host-Workers. */
export function processEnded(id: ProcessId): boolean {
  const processes = listAll();
  return processes.length > 0 && !processes.some(p => sameProcess(p, id));
}

/**
 * Beendet Prozesse, deren Argumente eine der Angaben aus `needles` als ganze Argumente enthalten, samt Nachfahren und Prozessgruppe. Die
 * Angaben müssen unverwechselbar sein (zufällige Lauf-Kennung); ein Programmname genügt nie. Vor jedem Signal wird die Liste neu gelesen.
 * Liefert false, wenn danach noch etwas läuft oder die Prozessliste nicht lesbar ist.
 */
export async function stopProcessesWith(needles: string[], graceMs: number): Promise<boolean> {
  if (!needles.length) return true;
  let known: Listed[] = [];
  const track = (): boolean => {
    const now = listAll(true);
    known = family(now, (p) => needles.some((n) => ` ${p.args} `.includes(` ${n} `)) || known.some((k) => sameProcess(k, p)));
    return now.length > 0;
  };
  const signal = (sig: NodeJS.Signals) => { for (const p of known) try { process.kill(p.pid, sig); } catch {} };
  for (const [sig, waitMs] of [["SIGTERM", graceMs], ["SIGKILL", 2_000]] as const) {
    if (!track()) return false;
    signal(sig);
    for (const end = Date.now() + waitMs; ;) {
      if (!track()) return false;
      if (!known.length) return true;
      if (Date.now() >= end) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return false;
}
