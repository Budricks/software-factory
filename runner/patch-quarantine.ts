import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Quarantine = { dir: string; uid: number; enabled?: () => boolean };
export const retentionDays = 14;
const day = 86_400_000;
const entry = /^(\d{13})-[0-9a-f]{12}-[1-9]\d*-[12]-[0-9a-f-]{36}\.patch$/;

// Der root-Runner und das persönliche Studio-Konto haben unterschiedliche UIDs.
// Weder Job, Repo noch Karte können Ablageort oder Eigentümer festlegen.
export function quarantineEnabled(flag = "/private/etc/software-factory-quarantine.enabled") {
  const st = lstatSync(flag, { throwIfNoEntry: false });
  return !!st && st.isFile() && st.uid === 0 && (st.mode & 0o7777) === 0o600 && st.size === 0;
}

export function studioQuarantine(): Quarantine | undefined {
  if (process.platform !== "darwin") return;
  let owner: number | undefined;
  return {
    enabled: quarantineEnabled,
    dir: "/private/var/software-factory-quarantaene",
    get uid() {
      if (owner !== undefined) return owner;
      const id = Number(execFileSync("/usr/bin/id", ["-u", "thomasswiderski"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
      if (!Number.isSafeInteger(id) || id <= 0) throw Error("Quarantäne-Konto nicht verfügbar.");
      return owner = id;
    },
  };
}

function privateDir(q: Quarantine, create: boolean): boolean {
  if (create) {
    const uid = q.uid; // Eigentümer vor der ersten Dateisystemänderung ermitteln.
    try {
      mkdirSync(q.dir, { mode: 0o700 });
      const fd = openSync(q.dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        fchmodSync(fd, 0o700);
        if (fstatSync(fd).uid !== uid) fchownSync(fd, uid, -1);
      } finally { closeSync(fd); }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  const st = lstatSync(q.dir, { throwIfNoEntry: false });
  if (!st && !create) return false;
  if (!st?.isDirectory() || st.uid !== q.uid || (st.mode & 0o7777) !== 0o700) throw Error("Unsichere Quarantäne.");
  // macOS-ACLs können neben den POSIX-Bits zusätzliche Leser zulassen.
  if (process.platform === "darwin") {
    const listing = execFileSync("/bin/ls", ["-lde", q.dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (/^\S*\+|^\s*\d+:/m.test(listing)) throw Error("Zusätzliche Quarantäne-Berechtigungen.");
  }
  return true;
}

export function saveBlockedPatch(q: Quarantine, repo: string, issue: number, attempt: 1 | 2, patch: string, now = Date.now()) {
  if (q.enabled && !q.enabled()) return;
  privateDir(q, true);
  if (!Number.isSafeInteger(issue) || issue < 1) throw Error("Ungültige Kartennummer.");
  const repoId = createHash("sha256").update(repo).digest("hex").slice(0, 12);
  const path = join(q.dir, [now, repoId, issue, attempt, randomUUID()].join("-") + ".patch");
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    if (fstatSync(fd).uid !== q.uid) fchownSync(fd, q.uid, -1);
    writeFileSync(fd, patch);
  } catch (e) {
    unlinkSync(path);
    throw e;
  } finally { closeSync(fd); }
}

export function expireBlockedPatches(q: Quarantine, now = Date.now()): number {
  if (!privateDir(q, false)) return 0;
  let removed = 0, failed = false;
  for (const name of readdirSync(q.dir)) {
    const match = entry.exec(name);
    if (!match || Number(match[1]) > now - retentionDays * day) continue;
    // unlink folgt keinem Link. Es werden nur einzelne Factory-Einträge entfernt.
    try { unlinkSync(join(q.dir, name)); removed++; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") failed = true; }
  }
  try { rmdirSync(q.dir); }
  catch (e) { if (!["ENOTEMPTY", "ENOENT", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
  if (failed) throw Error("Quarantäne-Bereinigung unvollständig.");
  return removed;
}
