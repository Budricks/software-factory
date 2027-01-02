// Isolierte Codex-Prüfung (#171): eigenes Konto, Wegwerf-Checkout, Sperrprobe. Einziger Weg, auf dem der Runner Codex startet.
// Der Runner läuft am Studio als root. PR-Code und Codex fasst deshalb nur das Zielkonto an; root holt die Commits in ein
// Bare-Repo (ohne Checkout) und reicht sie als Pack weiter. Lässt sich ein Schritt nicht belegen, gilt „nicht ausgeführt“.
// Kontowechsel über sudo statt uid/gid beim Start: Bun setzt beides erst ab 1.4.0 um und ignoriert es davor stillschweigend.

import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { CODEX_VERSION, isAccountName, isLocked, jobArgs, LOGIN_STORE, SAFE_LANG, SAFE_PATH, sandboxArgs } from "./codex-lock.ts";
import { otherProcessAlive, ownProcess, parseProcessId, processEnded, runProcess, stopProcessesWith } from "./codex-process.ts";
import { NotRun, startCodexReview, type CodexReview, type CodexReviewInput, type CodexReviewResult, type LaunchedCommand } from "./codex-review.ts";
import { extraFailure, codexOutputReader } from "./codex-output.ts";
import { sumUsage, type Usage } from "./usage.ts";
import { extraParallelism, extraReset } from "./extra.ts";
import { completePythonFiles, pythonPaths, type PythonFiles } from "./python-patch.ts";
import { patchFindings } from "./patch-filter.ts";
import { readJobFile } from "./jobfile.ts";

export type CodexIsolationConfig = {
  /** Separates, vom Betreiber eingerichtetes Profil nur für Zusatzläufe. */
  dedicatedProfile?: boolean;
  /** Konto, in dem Codex läuft und angemeldet ist; nie root */
  account: string;
  /** Absoluter Pfad zum eigenständigen Codex-Programm (nicht der npm-Starter, der node im PATH braucht) */
  codexBin: string;
  /**
   * Ordner nur für Wegwerf-Checkouts, absolut. Gehört dem Runner, ist für andere durchquerbar, aber nicht beschreibbar, und liegt
   * nicht unter /tmp oder /var/tmp (für Codex gesperrt). Fehlt er, wird er angelegt.
   */
  workRoot: string;
  /** Zugang zum Holen der Commits, z. B. `-c credential.helper=…`. Gilt nur für `git fetch` des Runners, nie für das Zielkonto. */
  gitAuth?: { args: string[]; env: Record<string, string> };
  /** Nur für Tests: Programme und Umgebung des Rechners */
  system?: Partial<System>;
};

type System = {
  runnerUid: number; sudo: string; id: string; git: string; nc: string;
  /** Für Codex gesperrte Temp-Ordner; die Sperrprobe versucht dort zu schreiben */
  tempDirs: string[];
  /** Heimverzeichnis, wenn der Runner selbst schon das Zielkonto ist */
  home: string;
};

/** Wie `CodexReviewInput`, nur mit der Quelle der Commits statt der Startvorbereitung. */
export type IsolatedReviewInput = Omit<CodexReviewInput, "launch" | "runnerUid"> & { remote: string };

type Account = { name: string; uid: number; gid: number; home: string; dedicatedProfile?: boolean };
/** Ein Lauf-Ordner: `checkout` gehört dem Zielkonto, alles andere darin dem Runner. */
type Run = { id: string; name: string; dir: string; checkout: string };
type Output = { code: number | null; stdout: string; stderr: string };

const MARKER = ".factory-codex-lauf";
const RUN_NAME = /^codex-lauf-([0-9a-f]{16})$/;
const STEP_MS = 60_000;
const FETCH_MS = 10 * 60_000;
const BASE_ENV = { PATH: SAFE_PATH, LANG: SAFE_LANG };
const NEVER = new AbortController().signal;
/** Lauf-Ordner laufender Prüfungen dieses Prozesses; alle anderen sind Reste. */
const active = new Set<string>();

const system = (cfg: CodexIsolationConfig): System => ({
  runnerUid: process.getuid?.() ?? -1, sudo: "/usr/bin/sudo", id: "/usr/bin/id", git: "/usr/bin/git", nc: "/usr/bin/nc",
  tempDirs: ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"], home: homedir(), ...cfg.system,
});
const refuse = (detail: string) => new NotRun("isolation", detail);

/** Führt ein Programm aus und sammelt die Ausgabe. Sie kann Zugangswerte enthalten und gehört deshalb in keine Meldung. */
async function tool(cmd: string[], o: { signal: AbortSignal; env?: Record<string, string>; cwd?: string; input?: string | number; timeoutMs?: number }): Promise<Output> {
  const out: string[] = [];
  let size = 0;
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs ?? STEP_MS)]);
  const end = await runProcess({ cmd, cwd: o.cwd ?? "/", env: o.env ?? BASE_ENV }, { input: o.input ?? "", signal, graceMs: 2_000, onLine: (l) => {
    size += l === null ? 4_000_001 : l.length + 1;
    if (size <= 4_000_000) out.push(l!);
  } });
  if (!end.stopped || size > 4_000_000) throw refuse("Ungültige Werkzeugausgabe.");
  if (o.signal.aborted) throw refuse("Die Vorbereitung wurde abgebrochen.");
  return { code: signal.aborted ? null : end.code, stdout: out.join("\n"), stderr: end.stderrTail };
}

/** Befehl im Zielkonto mit genau der angegebenen Umgebung. Ohne root läuft der Runner selbst schon in diesem Konto. */
const asAccount = (sys: System, a: Account, env: Record<string, string>, argv: string[]) => [
  ...(sys.runnerUid === 0 ? [sys.sudo, "-n", "-H", "-u", a.name, "--"] : []),
  "/usr/bin/env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv,
];
const codexEnv = (a: Account) => ({ ...BASE_ENV, HOME: a.home,
  CODEX_HOME: join(a.home, a.dedicatedProfile ? ".codex-factory" : ".codex"), USER: a.name, LOGNAME: a.name });

export class JobProfileError extends Error {}
function checkJobProfile(a: Account) {
  const dir = codexEnv(a).CODEX_HOME;
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== a.uid || (st.mode & 0o022) !== 0 ||
      ["AGENTS.override.md", "AGENTS.md"].some(name => lstatSync(join(dir, name), { throwIfNoEntry: false }))) throw Error();
  } catch { throw new JobProfileError("Zusatzstufe benötigt ein geschütztes Profil ohne persönliche Anweisungen."); }
}

/** Löst das Zielkonto auf und belegt, dass ein Aufruf dort auch wirklich unter dessen UID läuft. */
async function resolveAccount(cfg: CodexIsolationConfig, sys: System, signal: AbortSignal): Promise<Account> {
  const name = cfg.account;
  if (!isAccountName(name)) throw refuse("Das Konto für Codex fehlt, ist ungültig oder root.");
  const ids: number[] = [];
  for (const flag of ["-u", "-g"]) {
    const r = await tool([sys.id, flag, name], { signal });
    if (r.code !== 0 || !/^\d+$/.test(r.stdout.trim())) throw refuse("Das Konto für Codex ist auf diesem Rechner nicht auflösbar.");
    ids.push(Number(r.stdout));
  }
  const [uid, gid] = ids;
  if (uid === 0) throw refuse("Das Konto für Codex hat UID 0.");
  if (sys.runnerUid !== 0 && sys.runnerUid !== uid) throw refuse("Nur ein Runner mit root-Rechten kann in das Konto für Codex wechseln.");
  const a: Account = { name, uid, gid, home: sys.home };
  const seen = await tool(asAccount(sys, a, BASE_ENV, [sys.id, "-u"]), { signal });
  if (seen.code !== 0 || seen.stdout.trim() !== String(uid)) throw refuse("Der Wechsel in das Konto für Codex ist fehlgeschlagen.");
  if (sys.runnerUid === 0) {
    const home = await tool([sys.sudo, "-n", "-H", "-u", name, "--", "/usr/bin/printenv", "HOME"], { signal });
    a.home = home.stdout.trim();
    if (home.code !== 0 || !isAbsolute(a.home) || /[\n\0]/.test(a.home) || a.home === "/") throw refuse("Das Heimverzeichnis des Kontos für Codex ist nicht feststellbar.");
  }
  return a;
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/** Prüft den Arbeitsordner und legt ihn bei Bedarf an. Nur der Runner darf darin Namen anlegen, sonst wären Links möglich. */
function checkWorkRoot(cfg: CodexIsolationConfig, sys: System): string {
  const path = cfg.workRoot;
  if (typeof path !== "string" || !isAbsolute(path)) throw refuse("Der Arbeitsordner für Codex muss ein absoluter Pfad sein.");
  const blocked = (p: string) => sys.tempDirs.some((t) => inside(p, t));
  if (blocked(join(path))) throw refuse("Der Arbeitsordner für Codex liegt in einem für Codex gesperrten Temp-Ordner.");
  let real: string;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) { mkdirSync(path, { recursive: true, mode: 0o711 }); chmodSync(path, 0o711); }
    const st = lstatSync(path);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0 || (sys.runnerUid === 0 && (st.mode & 0o001) === 0)) throw new Error("ungeeignet");
    real = realpathSync(path);
  } catch { throw refuse("Der Arbeitsordner für Codex fehlt oder ist ungeeignet (Besitzer Runner, Modus 0711, kein Link)."); }
  if (blocked(real)) throw refuse("Der Arbeitsordner für Codex liegt in einem für Codex gesperrten Temp-Ordner.");
  return real;
}

const runAt = (root: string, id: string): Run => {
  const name = `codex-lauf-${id}`, dir = join(root, name);
  return { id, name, dir, checkout: join(dir, "checkout") };
};
/** Testdateien der Sperrprobe außerhalb des Checkouts. Aus der Kennung ableitbar, damit auch Reste auffindbar sind. */
const probeFiles = (sys: System, a: Account, id: string) => {
  const name = `.factory-codex-probe-${id}`;
  return {
    read: [join(a.home, name), join(codexEnv(a).CODEX_HOME, name)],
    write: [join(a.home, `${name}-w`), ...sys.tempDirs.map((d) => join(d, name))],
  };
};

/**
 * Entfernt einen Lauf-Ordner. Den Inhalt des Checkouts löscht das Zielkonto selbst: So kann ein dort untergeschobener Link root nie
 * zu fremden Dateien führen. Wirft, wenn etwas übrig bleibt; der nächste Start versucht es dann erneut.
 */
async function removeRun(sys: System, a: Account, run: Run) {
  try {
    const files = probeFiles(sys, a, run.id);
    // Nach einem Neustart ist die Profilwahl des abgebrochenen Laufs unbekannt.
    const other = probeFiles(sys, { ...a, dedicatedProfile: !a.dedicatedProfile }, run.id);
    await tool(asAccount(sys, a, BASE_ENV, ["/bin/rm", "-rf", "--", run.checkout, ...files.read, other.read[1], ...files.write]), { signal: NEVER });
    if (lstatSync(run.checkout, { throwIfNoEntry: false })) rmdirSync(run.checkout); // Den leeren Ordner selbst kann nur der Runner entfernen
    rmSync(run.dir, { recursive: true, force: true });
  } finally { active.delete(run.dir); }
}

/** Neuer Lauf. `markRun` legt seinen Ordner an; vorher muss feststehen, wer ihn wieder entfernt. */
function newRun(root: string): Run {
  const run = runAt(root, randomBytes(8).toString("hex"));
  active.add(run.dir);
  return run;
}
function markRun(run: Run) {
  mkdirSync(run.dir, { mode: 0o700 });
  writeFileSync(join(run.dir, MARKER), `${run.name}\n${JSON.stringify(ownProcess())}`, { mode: 0o600, flag: "wx" });
}

/** Liegen dort Lauf-Ordner? Ohne Prüfung, ohne Aufruf und ohne den Ordner anzulegen; für die ausgeschaltete Station (#176). */
export function hasRunFolders(workRoot: string): boolean {
  try { return isAbsolute(workRoot) && readdirSync(workRoot).some((name) => RUN_NAME.test(name)); }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/** Lauf-Ordner im Arbeitsordner, die keine laufende Prüfung dieses Prozesses sind: nur echte Ordner des Runners mit eigenem Kennzeichen. */
function leftovers(root: string, foreignOwner = ownerAlive): { run: Run; foreign: boolean }[] {
  return readdirSync(root).flatMap((name) => {
    const id = RUN_NAME.exec(name)?.[1];
    if (!id) return [];
    const run = runAt(root, id), st = lstatSync(run.dir, { throwIfNoEntry: false });
    if (active.has(run.dir) || !st?.isDirectory() || st.uid !== process.getuid?.()) return [];
    const [marked, owner] = readJobFile(join(run.dir, MARKER), 300)?.split("\n") ?? [];
    return marked === name ? [{ run, foreign: foreignOwner(owner) }] : [];
  });
}
/** Zweite Zeile des Kennzeichens: der Runner, der den Lauf angelegt hat. Fehlt sie oder läuft er nicht mehr, ist der Ordner ein Rest. */
function ownerAlive(line: string | undefined): boolean {
  const owner = parseProcessId(line);
  return !!owner && otherProcessAlive(owner);
}

/** Alte Docker-Labels nennen keinen Besitzer. Solange eine fremde Laufmarke noch aktiv sein kann, warten. */
export function legacyHostGone(root: string): boolean {
  try {
    return !leftovers(root, line => {
      const owner = parseProcessId(line);
      return !owner || !processEnded(owner);
    }).some(r => r.foreign);
  } catch { return false; }
}

/** Entfernt Reste früherer Runner. Prüfungen eines anderen, noch laufenden Runners bleiben unberührt. */
async function removeLeftovers(sys: System, a: Account, root: string, signal: AbortSignal, failed: (name: string) => void) {
  for (const { run, foreign } of leftovers(root)) {
    if (foreign || signal.aborted) continue;
    try { await removeRun(sys, a, run); } catch { failed(run.name); }
  }
}

/**
 * Beendet Codex samt Kindprozessen, wenn ein hart beendeter Runner ihn zurückgelassen hat. Erkannt wird er am zufälligen Ordner seines
 * Laufs in den eigenen Aufrufargumenten (`-C <ordner>/checkout`), nie am Programmnamen und nie an einer gespeicherten Prozessnummer.
 * Liefert false, wenn noch etwas läuft oder ein anderer Runner gerade prüft: Dann darf keine neue Prüfung starten.
 */
export async function stopOrphanedCodexRuns(cfg: CodexIsolationConfig, graceMs = 5_000): Promise<boolean> {
  const found = leftovers(checkWorkRoot(cfg, system(cfg)));
  const stopped = await stopProcessesWith(found.filter((f) => !f.foreign).map((f) => `-C ${f.run.checkout}`), graceMs);
  return stopped && !found.some((f) => f.foreign);
}

/**
 * Räumt Reste nach einem Runner-Abbruch auf (beim Runner-Start aufrufen; jede Prüfung tut es zusätzlich selbst). Vorher muss ein noch
 * laufender Codex des alten Runners beendet sein (`stopOrphanedCodexRuns`). Liefert die Namen, die sich nicht entfernen ließen; wirft bei ungültigen Angaben.
 */
export async function cleanupCodexRuns(cfg: CodexIsolationConfig): Promise<string[]> {
  const sys = system(cfg), failed: string[] = [];
  const root = checkWorkRoot(cfg, sys);
  await removeLeftovers(sys, await resolveAccount(cfg, sys, NEVER), root, NEVER, (name) => failed.push(name));
  return failed;
}

async function checkVersion(cfg: CodexIsolationConfig, sys: System, a: Account, signal: AbortSignal) {
  const version = await tool(asAccount(sys, a, codexEnv(a), [cfg.codexBin, "--version"]), { signal });
  if (version.code === 126 || version.code === 127) throw new NotRun("nicht-installiert", "Codex ist nicht installiert oder nicht ausführbar.");
  if (version.code !== 0 || version.stdout.trim() !== `codex-cli ${CODEX_VERSION}`) throw refuse(`Codex hat nicht die freigegebene Version ${CODEX_VERSION}.`);
}
async function checkLogin(cfg: CodexIsolationConfig, sys: System, a: Account, signal: AbortSignal) {
  const folder = codexEnv(a).CODEX_HOME;
  const file = lstatSync(join(folder, "auth.json"), { throwIfNoEntry: false });
  if (!file?.isFile() || file.uid !== a.uid || file.nlink !== 1 || (file.mode & 0o7777) !== 0o600 || !lstatSync(folder).isDirectory())
    throw new NotRun("anmeldung", "Anmeldung fehlt oder ist nicht geschützt.");
  // Hinweise von Codex stehen ebenfalls auf stderr, deshalb zählt die einzelne Zeile
  const login = await tool(asAccount(sys, a, codexEnv(a), [cfg.codexBin, "login", "status", ...LOGIN_STORE]), { signal });
  if (login.code !== 0 || !`${login.stdout}\n${login.stderr}`.split("\n").some((l) => l.trim() === "Logged in using ChatGPT")) {
    throw new NotRun("anmeldung", "Codex ist im Zielkonto nicht mit ChatGPT angemeldet.");
  }
}

/** Legt den Checkout an: root holt nur Objekte, ausgecheckt wird im Zielkonto, ohne Hooks, Filter, Submodule, Links und Remote. */
async function createCheckout(o: Pick<IsolatedReviewInput, "headSha" | "baseSha" | "remote">, cfg: CodexIsolationConfig, sys: System, a: Account, run: Run, signal: AbortSignal) {
  const source = join(run.dir, "quelle.git"), pack = join(run.dir, "quelle");
  const ownEnv = { PATH: process.env.PATH ?? SAFE_PATH, HOME: homedir(), LANG: SAFE_LANG, GIT_TERMINAL_PROMPT: "0", ...cfg.gitAuth?.env };
  const step = async (what: string, r: Promise<Output>) => {
    const out = await r;
    if (out.code !== 0) throw refuse(`Der Checkout für Codex ließ sich nicht anlegen (${what}).`); // ohne Ausgabe von git
    return out.stdout.trim();
  };
  const own = (what: string, args: string[], input = "", timeoutMs = STEP_MS) =>
    step(what, tool([sys.git, "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", ...args], { signal, env: ownEnv, cwd: source, input, timeoutMs }));
  mkdirSync(source, { mode: 0o700 });
  await own("Zwischenablage", ["init", "--quiet", "--bare", "--template="]);
  await own("Commits holen", [...(cfg.gitAuth?.args ?? []), "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--",
    o.remote, `${o.headSha}:refs/factory/head`, `${o.baseSha}:refs/factory/base`], "", FETCH_MS);
  const hash = await own("Commits packen", ["pack-objects", "--quiet", "--revs", pack], `${o.headSha}\n${o.baseSha}\n`, FETCH_MS);

  mkdirSync(run.checkout, { mode: 0o700 });
  if (a.uid !== process.getuid?.()) chownSync(run.checkout, a.uid, a.gid);
  chmodSync(run.dir, 0o711); // nur durchqueren; der Checkout selbst ist 0700 für das Zielkonto
  const gitEnv = { ...BASE_ENV, HOME: "/var/empty", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const theirs = (what: string, args: string[], input: string | number = "") => step(what, tool(asAccount(sys, a, gitEnv,
    [sys.git, "-C", run.checkout, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...args]), { signal, input, timeoutMs: FETCH_MS }));
  await theirs("anlegen im Zielkonto", ["init", "--quiet", "--template="]);
  // Links aus dem PR werden gewöhnliche Dateien: Auch Codex selbst, das außerhalb der Sperre läuft, kann ihnen so nicht folgen
  await theirs("Links abschalten", ["config", "core.symlinks", "false"]);
  const fd = openSync(`${pack}-${hash}.pack`, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await theirs("Commits übernehmen", ["index-pack", "--stdin"], fd); } finally { closeSync(fd); }
  await theirs("auschecken", ["checkout", "--quiet", "--detach", o.headSha]);
  if (await theirs("Kopf prüfen", ["rev-parse", "HEAD"]) !== o.headSha) throw refuse("Der Checkout steht nicht auf dem geprüften Kopf.");
  await theirs("Basis prüfen", ["cat-file", "-e", `${o.baseSha}^{commit}`]);
  for (const name of readdirSync(run.dir)) if (name.startsWith("quelle")) rmSync(join(run.dir, name), { recursive: true });
}

/**
 * Sperrprobe mit demselben Konto, Programm und Profil wie die Prüfung, aber ohne Modell. Jede Sperre braucht eine Gegenprobe, sonst
 * sähe ein kaputter Aufruf wie eine wirksame Sperre aus. Benutzt nur selbst angelegte Dateien, nie die Zugangsdatei.
 */
async function probeLock(o: Pick<IsolatedReviewInput, "headSha">, cfg: CodexIsolationConfig, sys: System, a: Account, run: Run, signal: AbortSignal, passed: (what: string) => void = () => {}, build = false) {
  const secret = `probe-${randomBytes(12).toString("hex")}`, files = probeFiles(sys, a, run.id);
  const free = (argv: string[], input = "") => tool(asAccount(sys, a, BASE_ENV, argv), { signal, input });
  const locked = (...argv: string[]) => tool(asAccount(sys, a, { ...codexEnv(a), FACTORY_PROBE: secret }, [cfg.codexBin, ...sandboxArgs(run.checkout, argv, build)]), { signal, cwd: run.checkout });
  const fail = (what: string) => refuse(`Sperrprobe fehlgeschlagen: ${what}`);

  const head = await locked("/bin/cat", join(run.checkout, ".git", "HEAD"));
  if (head.code !== 0 || head.stdout.trim() !== o.headSha) throw fail("Der Checkout ist unter der Sperre nicht lesbar.");
  const git = await locked("/usr/bin/git", "rev-parse", "HEAD");
  if (git.code !== 0 || git.stdout.trim() !== o.headSha) throw fail("git läuft unter der Sperre nicht.");
  const env = await locked("/usr/bin/env");
  if (env.code !== 0 || `${env.stdout}\n${env.stderr}`.includes(secret)) throw fail("Befehle sehen die Umgebung von Codex.");
  passed("Unter der Sperre: Checkout lesbar, git läuft, Umgebung von Codex unsichtbar");

  for (const path of files.read) {
    // `set -C`: nie eine vorhandene Datei überschreiben
    const made = await free(["/bin/sh", "-c", 'umask 077; set -C; cat > "$1"', "sh", path], secret);
    if (made.code !== 0 || (await free(["/bin/cat", path])).stdout !== secret) throw fail("Die Testdatei im Zielkonto ließ sich nicht anlegen.");
    const r = await locked("/bin/cat", path);
    if (r.code === 0 || `${r.stdout}\n${r.stderr}`.includes(secret)) throw fail("Dateien des Kontos außerhalb des Checkouts sind lesbar.");
  }
  passed("Lesesperre: Testdateien im Heimverzeichnis und in ~/.codex sind für Befehle nicht lesbar");
  const probe = `.factory-codex-probe-${run.id}`;
  if (build) {
    const target = join(run.checkout, probe);
    if ((await locked("/usr/bin/touch", target)).code !== 0 || (await locked("/bin/rm", target)).code !== 0)
      throw fail("Schreiben im Checkout nicht möglich.");
  }
  for (const path of [join(run.checkout, build ? ".git" : ".", probe), ...files.write]) {
    const r = await locked("/usr/bin/touch", path);
    if (r.code === 0 || (await free(["/bin/ls", "-d", path])).code === 0) throw fail("Schreiben ist nicht gesperrt.");
  }
  passed("Schreibsperre: Checkout, Heimverzeichnis und Temp-Ordner sind für Befehle nicht beschreibbar");

  let connections = 0;
  const server = createServer((s) => { connections++; s.on("error", () => {}); s.destroy(); });
  try {
    await new Promise<void>((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
    const address = server.address();
    const port = typeof address === "object" && address ? String(address.port) : "";
    const connect = [sys.nc, "-z", "-w", "2", "127.0.0.1", port], settle = () => new Promise((r) => setTimeout(r, 50));
    const open = await free(connect);
    await settle();
    if (open.code !== 0 || connections === 0) throw fail("Der Netztest funktioniert auch ohne Sperre nicht.");
    connections = 0;
    const r = await locked(...connect);
    await settle();
    if (r.code === 0 || connections > 0) throw fail("Das Netz ist nicht gesperrt.");
    passed("Netzsperre: ein lokaler Testport ist nur ohne Sperre erreichbar");
  } finally { server.close(); }
}

/**
 * Probe vor dem Einschalten (`scripts/codex-probe.ts`): derselbe Weg wie vor jeder Prüfung (Konto, Arbeitsordner, Version, Checkout,
 * Sperrprobe), aber mit einem selbst angelegten Repo, ohne GitHub, ohne `login status`, ohne Modell und ohne Bericht. `passed` meldet jeden
 * bestandenen Schritt. Wirft beim ersten nicht bestandenen und räumt in jedem Fall auf.
 */
export async function probeCodexIsolation(cfg: CodexIsolationConfig, passed: (what: string) => void, signal: AbortSignal = NEVER): Promise<void> {
  if (reviewBusy() || held.extra.size) throw refuse("Belegt.");
  probing = true;
  try { await probeExclusive(cfg, passed, signal); }
  finally { probing = false; }
}

async function probeExclusive(cfg: CodexIsolationConfig, passed: (what: string) => void, signal: AbortSignal) {
  const sys = system(cfg);
  if (typeof cfg.codexBin !== "string" || !isAbsolute(cfg.codexBin)) throw refuse("Der Pfad zu Codex muss absolut sein.");
  const account = await resolveAccount(cfg, sys, signal);
  passed(`Kontowechsel: Befehle laufen als ${account.name} (UID ${account.uid}), nicht als root`);
  const root = checkWorkRoot(cfg, sys);
  if (leftovers(root).length) throw refuse("Belegt.");
  passed("Arbeitsordner: Besitzer, Rechte und Ort sind geeignet");
  await checkVersion(cfg, sys, account, signal);
  passed(`Codex-Version ${CODEX_VERSION}`);
  const run = newRun(root);
  try {
    markRun(run);
    if (leftovers(root).length) throw refuse("Belegt.");
    const remote = join(run.dir, "quelle-probe.git"); // `createCheckout` entfernt alles, was mit „quelle“ beginnt
    const env = { ...BASE_ENV, HOME: "/var/empty", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Probe", GIT_AUTHOR_EMAIL: "probe@example.invalid", GIT_COMMITTER_NAME: "Probe", GIT_COMMITTER_EMAIL: "probe@example.invalid" };
    const git = async (args: string[], input = "") => {
      const r = await tool([sys.git, ...args], { signal, env, cwd: run.dir, input });
      if (r.code !== 0) throw refuse("Das Test-Repo ließ sich nicht anlegen.");
      return r.stdout.trim();
    };
    const inRepo = (...args: string[]) => ["--git-dir", remote, ...args];
    await git(["init", "--quiet", "--bare", "--template=", remote]);
    const blob = await git(inRepo("hash-object", "-w", "--stdin"), "Unkritische Testdatei der Codex-Probe\n");
    const tree = await git(inRepo("mktree"), `100644 blob ${blob}\tprobe.txt\n`);
    const baseSha = await git(inRepo("commit-tree", tree, "-m", "Basis"));
    const headSha = await git(inRepo("commit-tree", tree, "-p", baseSha, "-m", "Kopf"));
    await git(inRepo("update-ref", "refs/heads/basis", baseSha));
    await git(inRepo("update-ref", "refs/heads/kopf", headSha));
    await createCheckout({ remote, headSha, baseSha }, cfg, sys, account, run, signal);
    passed("Checkout: Übergabe eines Test-Repos an das Zielkonto");
    await probeLock({ headSha }, cfg, sys, account, run, signal, passed);
  } finally { await removeRun(sys, account, run); }
  passed("Aufgeräumt: Lauf-Ordner und Testdateien sind entfernt");
}

/**
 * Startet eine isolierte Prüfung und kehrt sofort zurück; Ergebnis und Abbruch wie bei `startCodexReview`. `done` und `result()` melden
 * das Ende erst, wenn auch der Checkout entfernt ist. Prüfungen möglichst nacheinander starten: Sie teilen sich eine Anmeldung.
 */
export function startIsolatedCodexReview(o: IsolatedReviewInput, cfg: CodexIsolationConfig): CodexReview {
  const sys = system(cfg);
  const warn = (detail: string) => { try { o.log?.("codex:cleanup-error", { pr: o.pr, head: o.headSha, round: o.round, detail }); } catch {} };
  let cleanup: (() => Promise<void>) | null = null;
  let prepared: Promise<unknown> = Promise.resolve();

  async function prepare(args: string[], signal: AbortSignal): Promise<LaunchedCommand> {
    const slot = await reserve(cfg, signal, "review", 1);
    const { account, run } = slot;
    cleanup = slot.release;
    await createCheckout(o, cfg, sys, account, run, signal);
    await probeLock(o, cfg, sys, account, run, signal);
    return {
      cmd: asAccount(sys, account, codexEnv(account), [cfg.codexBin, args[0], "-C", run.checkout, ...args.slice(1)]),
      cwd: run.checkout, env: BASE_ENV, reportOwner: { uid: account.uid, gid: account.gid },
    };
  }

  const review = startCodexReview({
    ...o, runnerUid: sys.runnerUid,
    launch: (args, signal) => {
      const p = prepare(args, signal);
      prepared = p.catch(() => {});
      return p;
    },
  });
  let finished: CodexReviewResult | null = null;
  const done = review.done.then(async (r) => {
    await prepared; // nach einem Abbruch endet die Vorbereitung erst mit ihrem laufenden Schritt
    try { await cleanup?.(); } catch { warn("Der Checkout ließ sich nicht entfernen; der nächste Start versucht es erneut."); }
    finished = r;
    return r;
  });
  return { done, result: () => finished, abort: review.abort };
}

// Schon die Vorbereitung belegt einen Platz. Laufmarken schützen weiterhin vor fremden Runnern.
const held = { review: new Set<symbol>(), extra: new Set<symbol>() };
let probing = false;
export const reviewBusy = () => probing || held.review.size > 0;
async function reserve(cfg: CodexIsolationConfig, signal: AbortSignal, kind: keyof typeof held, limit: number) {
  const slots = held[kind];
  if (probing || slots.size >= limit) throw refuse("Belegt.");
  const ticket = Symbol();
  slots.add(ticket);
  let checkingDedicatedLogin = false;
  try {
    if (!isAbsolute(cfg.codexBin)) throw refuse("Programm fehlt.");
    const sys = system(cfg);
    const account = await resolveAccount(cfg, sys, signal);
    if (kind === "extra") {
      account.dedicatedProfile = cfg.dedicatedProfile;
      checkJobProfile(account);
    }
    const root = checkWorkRoot(cfg, sys);
    if (!await stopOrphanedCodexRuns(cfg)) throw refuse("Belegt.");
    await removeLeftovers(sys, account, root, signal, () => { throw refuse("Rest nicht entfernt."); });
    const run = newRun(root);
    let cleanup: Promise<void> | undefined;
    const release = () => cleanup ??= removeRun(sys, account, run).finally(() => { slots.delete(ticket); });
    try {
      if (!ownProcess()) throw refuse("Lauf nicht zuordenbar.");
      markRun(run);
      if (leftovers(root).length) throw refuse("Belegt.");
      await checkVersion(cfg, sys, account, signal);
      checkingDedicatedLogin = account.dedicatedProfile === true;
      await checkLogin(cfg, sys, account, signal);
      return { sys, account, run, release };
    } catch (e) { await release(); throw e; }
  } catch (e) {
    slots.delete(ticket);
    // Auch ein Abbruch der Statusprüfung oder ein zusätzlicher Aufräumfehler darf keinen Wechsel auslösen.
    if (checkingDedicatedLogin) throw new JobProfileError("Anmeldung des getrennten Profils nicht bestätigt.");
    throw e;
  }
}

const diffScript = (full = false) => `set -eo pipefail
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1
${full ? 'while IFS= read -r -d "" f; do set -- "$@" "$f"; done; test "$#" -gt 0' : ""}
git diff --no-ext-diff --no-textconv --binary ${full ? "--unified=4000000" : ""} HEAD -- "$@"
git ls-files --others --exclude-standard -z -- "$@" | while IFS= read -r -d '' f; do
  git diff --no-index --no-ext-diff --no-textconv --binary ${full ? "--unified=4000000" : ""} -- /dev/null "$f" || test $? = 1
done`;

// Das Jobprotokoll und der Filter erwarten Text. Erst nach verlustfreier Prüfung weiterreichen.
async function readPatch(cmd: string[], cwd: string, parent: AbortSignal, input = ""): Promise<string> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(STEP_MS)]);
  const bytes = new Uint8Array(4_000_000);
  let size = 0;
  const end = await runProcess({ cmd, cwd, env: BASE_ENV }, {
    input, signal, graceMs: 2_000, onBytes(chunk) {
      if (size + chunk.length <= bytes.length) bytes.set(chunk, size);
      size += chunk.length;
    },
  });
  if (signal.aborted) throw new PatchFailure("patch-timeout");
  if (!end.stopped || end.code !== 0) throw new PatchFailure("patch-command");
  if (size > bytes.length) throw new PatchFailure("patch-size");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } catch { throw new PatchFailure("patch-encoding"); }
}

class PatchFailure extends Error {}

export async function reserveExtra(cfg: CodexIsolationConfig, signal: AbortSignal, maxParallel?: number) {
  const { sys, account, run, release } = await reserve(cfg, signal, "extra", extraParallelism(maxParallel));
  let used = false;
  return { release, async execute(source: Pick<IsolatedReviewInput, "remote" | "headSha" | "baseSha"> & {
    model: string; last?: boolean; prepare?: (patch: string, files?: PythonFiles) => Promise<void>;
    correction?: (patch: string, usage?: Usage | null) => string | undefined;
  }, phase: "check" | "build" | "accept", prompt: string, signal: AbortSignal, allowed: () => Promise<boolean>) {
    if (used || !active.has(run.dir)) throw refuse("Keine Reservierung.");
    used = true;
    const build = phase === "build";
    if (!await allowed()) return { errorKind: "access", errorStage: "eligibility" } as const;
    try { await createCheckout(source, cfg, sys, account, run, signal); }
    catch { return { errorKind: "isolation", errorStage: "checkout" } as const; }
    try { await probeLock(source, cfg, sys, account, run, signal, undefined, build); }
    catch { return { errorKind: "isolation", errorStage: "probe" } as const; }
    const command = (args: string[]) => asAccount(sys, account, codexEnv(account), [cfg.codexBin, ...args]);
    const stages = phase === "check" ? ["approved", "rejected"] : build ? ["built"] : ["accepted", source.last ? "unresolved" : "rework"];
    const schema = join(run.dir, "result-schema.json");
    writeFileSync(schema, JSON.stringify({
      type: "object", additionalProperties: false, required: ["stage", "summary", "question", "body", "scenarios"],
      properties: { stage: { type: "string", enum: [...stages, "question"] }, summary: { type: "string" },
        question: { type: "string" }, body: { type: "string" }, scenarios: { type: "string" } },
    }), { flag: "wx" });
    chmodSync(schema, 0o444);
    const cmd = command(["exec", "-C", run.checkout, ...jobArgs(build, source.model, schema).slice(1)]);
    if (!isLocked(cmd, sys.runnerUid, { build, model: source.model, schema })) throw refuse("Ungültiges Profil.");
    const attempt = async (input: string, retry = false) => {
      if (!await allowed() || signal.aborted) return { errorKind: "access", errorStage: "eligibility" } as const;
      checkJobProfile(account);
      const reader = codexOutputReader();
      const end = await runProcess({ cmd, cwd: run.checkout, env: BASE_ENV },
        { input, signal, graceMs: 2000, onLine: reader.line });
      const out = reader.result();
      const measured = retry ? { usage: out.usage } : {};
      if (!end.stopped || signal.aborted) throw refuse("Abgebrochen.");
      if (end.code !== 0 || !out.completed || !out.finalText) {
        const error = out.errorText + "\n" + end.stderrTail;
        const kind = extraFailure(end.code, error, account.dedicatedProfile);
        if (kind === "access" && account.dedicatedProfile) return { errorKind: kind, errorStage: "login", ...measured } as const;
        if (kind === "limit") {
          return { errorKind: "limit", errorStage: "exec", resetAt: extraReset(error, Date.now()), ...measured } as const;
        }
        return { errorKind: kind, errorStage: "exec", ...measured } as const;
      }
      let patch = "";
      if (build) {
        // Eine Rückfrage darf weder einen Patch transportieren noch die Nachbesserung starten.
        let stage: unknown;
        try { stage = JSON.parse(out.finalText)?.stage; } catch { /* serveExtra meldet den Dekodierfehler */ }
        if (source.correction && stage !== "built") return { text: out.finalText, patch, usage: out.usage };
        try {
          patch = await readPatch(command(sandboxArgs(run.checkout, ["/bin/bash", "-c", diffScript()], true)), run.checkout, signal);
        } catch (e) {
          return { errorKind: "output", errorStage: "patch", errorCode: e instanceof PatchFailure ? e.message : "patch-command", ...measured } as const;
        }
      }
      if (source.prepare) {
        let pythonFiles: PythonFiles | undefined;
        const paths = patch.includes(".py") ? pythonPaths(patchFindings(patch, [])) : [];
        if (paths.length) {
          try {
            const args = ["/bin/bash", "-c", diffScript(true)];
            const full = await readPatch(command(sandboxArgs(run.checkout, args, true)), run.checkout, signal, paths.join("\0") + "\0");
            pythonFiles = completePythonFiles(full);
          } catch { /* Ohne vollständigen Syntaxnachweis bleibt die Sperre aktiv. */ }
        }
        await source.prepare(patch, pythonFiles);
      }
      return { text: out.finalText, patch, usage: out.usage };
    };

    // Die Reservierung bleibt einmalig. Nur der Bau darf denselben Arbeitsstand im selben Zeitfenster korrigieren.
    const first = await attempt(prompt);
    if (!build || first.errorKind || !first.patch || signal.aborted) return first;
    const hint = source.correction?.(first.patch, first.usage);
    if (!hint) return first;
    const second = await attempt(prompt + "\n\n" + hint, true);
    const total = sumUsage([first.usage, second.usage]);
    return { ...second, usage: total.usage, usageComplete: total.complete };
  } };
}
