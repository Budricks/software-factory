import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type AutoFill = {
  version: 1;
  priority: string[];
  blocked: string[];
  factoryAllow: number[];
};

export function validateAutoFill(value?: AutoFill) {
  if (value === undefined) return;
  if (value?.version !== 1 || !Array.isArray(value.priority) || !Array.isArray(value.blocked) ||
      !Array.isArray(value.factoryAllow) || !value.priority.every(r => typeof r === "string" && /^[\w.-]+\/[\w.-]+$/.test(r)) ||
      !value.blocked.every(k => typeof k === "string" && /^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(k)) ||
      !value.factoryAllow.every(n => Number.isSafeInteger(n) && n > 0)) {
    throw Error("Ungültige autoFill-Konfiguration. Erwartet werden Version 1, priority, blocked und factoryAllow.");
  }
}

export const halt = (name: string) => name.toLowerCase() === "factory:halt";

export function locked(policy: AutoFill | undefined, factoryRepo: string | undefined, repo: string,
  card: { number: number; labels: { name: string }[] }) {
  if (card.labels.some(l => halt(l.name)) || card.labels.length >= 100) return true;
  if (!policy) return false;
  const stages = card.labels.filter(l => /^factory:/i.test(l.name));
  if (stages.length > 1 || stages.some(l => !l.name.startsWith("factory:"))) return true;
  const name = repo.toLowerCase();
  if (policy.blocked.some(k => k.toLowerCase() === name + "#" + card.number)) return true;
  const factory = (factoryRepo ?? "Budricks/software-factory").toLowerCase();
  return name === factory ? !policy.factoryAllow.includes(card.number) : name.endsWith("/software-factory");
}

export type Attempts = { day: string; count: number };
const berlin = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" });
export function nextAttempt(prev?: Attempts): Attempts | undefined {
  const day = berlin.format(Date.now());
  const count = prev?.day === day ? prev.count : 0;
  return count < 2 ? { day, count: count + 1 } : undefined;
}

type Capacity = {
  at: string; occupied: number; maxParallel: number; stock: number; text: string;
  freeSince?: string; reason?: "Vorrat leer" | "Sperre" | "Ratenlimit-Pause"; stockAsOf?: string | null;
};

// Auch während einer GitHub-Sperre rein lokal lesbar. Die Zeit läuft über Neustarts weiter.
export function capacityReport(dir: string, maxParallel: number, occupied: number, stock: number,
  blocked: boolean, paused = false): Capacity {
  const file = join(dir, "capacity.json");
  const now = Date.now(), at = new Date(now).toISOString();
  let previous: Capacity | undefined;
  try { previous = JSON.parse(readFileSync(file, "utf8")); }
  catch { /* Erste Messung oder unlesbarer Bericht: ab jetzt zählen. */ }
  const since = previous?.freeSince;
  if (paused) stock = previous?.stock ?? 0;
  const report: Capacity = { at, occupied, maxParallel, stock, text: `${occupied} von ${maxParallel} belegt, Vorrat ${stock}` };
  report.stockAsOf = paused ? previous?.stockAsOf ?? null : at;
  if (paused) report.text += report.stockAsOf ? " (letzter Stand)" : " (noch nicht erhoben)";
  if (occupied < maxParallel) {
    report.freeSince = since && Date.parse(since) <= now ? since : at;
    if (paused) report.reason = "Ratenlimit-Pause";
    else if (now - Date.parse(report.freeSince) >= 600_000) report.reason = blocked || stock ? "Sperre" : "Vorrat leer";
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify(report), { mode: 0o600 });
  renameSync(file + ".tmp", file);
  return report;
}
