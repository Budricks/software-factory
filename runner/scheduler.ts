// Fairer Planer: verteilt freie Agent-Plätze reihum über alle Repositories.
// Rein und deterministisch: kein Docker, kein GitHub, keine Uhr. Der Runner sammelt erst die startfähigen
// Aufträge aller Repos ein, fragt dann den Planer und startet genau die Aufträge aus `start`.

/**
 * Art eines Auftrags für die Prioritätsregel (siehe docs/scheduler.md, „Priorität und Alterung“).
 * accept: unabhängige Abnahme · rework: Rückläufer aus der Abnahme oder Änderungswunsch am PR ·
 * codex: Codex-Prüfung nach bestandener Abnahme (läuft auf dem Host, runner/codex-station.ts) ·
 * resume: Wiederaufnahme nach Antwort oder Fehler/verlorenem Lauf · build: Bau nach Freigabe · check: neue Prüfung.
 */
export type JobKind = "accept" | "rework" | "codex" | "resume" | "build" | "check";

/** Vorsprung je Art in Minuten: ein Auftrag zählt, als warte er so viel länger. Neue Prüfungen haben keinen Vorsprung. */
export const HEAD_START_MINUTES: Record<JobKind, number> = { accept: 240, rework: 240, codex: 240, resume: 120, build: 60, check: 0 };

/** Ordnet Phase und Modus des Runners einer Art zu. */
export function jobKind(phase: string, mode: string): JobKind {
  if (phase === "accept") return "accept";
  if (mode === "rework" || mode === "change-request") return "rework";
  if (mode === "answer" || mode === "retry") return "resume";
  return phase === "build" ? "build" : "check";
}

/** Schlüssel eines Auftrags in Log und Zustandsdateien: `owner/repo#12`. */
export const jobKey = (job: { repo: string; issue: number }) => `${job.repo}#${job.issue}`;
/** Repo-Teil eines Schlüssels aus `jobKey`. */
export const repoOfKey = (key: string) => key.slice(0, key.lastIndexOf("#"));

/**
 * Ein startfähiger Auftrag. Der Runner hängt eigene Felder an (z. B. Startfunktion); der Planer reicht sie durch.
 * Ohne `kind`/`waitingSince` gilt der Auftrag als neue Prüfung, die gerade erst wartet.
 */
export type Candidate = { repo: string; issue: number; kind?: JobKind; waitingSince?: string; createdAt?: string };
/** Ein laufender Job (Container oder Codex-Prüfung), zählt gegen globales und Projektlimit. */
export type RunningJob = { repo: string; issue: number };
/**
 * Warum ein Auftrag in diesem Durchlauf nicht startet (genau ein Grund je Auftrag, Bedeutung: docs/scheduler.md, „Wartegründe“).
 * global-limit: schon vor der Vergabe alle globalen Plätze belegt · repo-limit: sein Repo hat das Projektlimit erreicht ·
 * next-round: es gab freie Plätze, die gingen aber nach Fairness/Priorität an andere · dependency: bekannt, aber nicht
 * startfähig (wartet auf Antwort oder Abhängigkeit).
 */
export type WaitReason = "global-limit" | "repo-limit" | "next-round" | "dependency";

export type PlanInput<C extends Candidate> = {
  /** 66A: feste Reihenfolge statt Reihum. Übrige Repos folgen in Konfigurationsreihenfolge. */
  priority?: string[];
  /** Konfigurierte Repositories; ihre Reihenfolge entscheidet nur bei vollständigem Gleichstand. */
  repos: string[];
  /** Startfähige Aufträge aller Repos. Die Reihenfolge je Repo bestimmt der Planer (Priorität und Alterung). */
  candidates: C[];
  /** Bekannte, aber nicht startfähige Aufträge (warten auf Antwort/Abhängigkeit). Starten nie, zählen nicht für `spare`. */
  blocked?: C[];
  running: RunningJob[];
  /** Weitere belegte globale Plätze ohne Repo (z. B. ein laufender Verbesserungs-Lauf). */
  otherBusy?: number;
  maxParallel: number;
  /** Höchstens so viele gleichzeitige Jobs je Repo. Nicht gesetzt: nur das globale Limit gilt. */
  maxParallelPerRepo?: number;
  /** Letzter Jobstart je Repo (ISO-Zeit, dauerhaft gespeichert). Bei Gleichstand kommt das am längsten nicht bediente Repo dran. */
  lastStarted?: Record<string, string>;
  /** Aktuelle Zeit (ISO) für die Alterung; nur der Runner kennt die Uhr. */
  now?: string;
};

export type Plan<C extends Candidate> = {
  start: C[];
  waiting: { candidate: C; reason: WaitReason }[];
  /**
   * Plätze für Zusatzarbeit (Improve) nach der Vergabe. 0, sobald ein regulärer Auftrag wartet – auch wenn er nur
   * am Projektlimit hängt: Improve läuft lange und würde den Platz sonst blockieren, wenn das Projekt wieder darf.
   */
  spare: number;
};

export function plan<C extends Candidate>(input: PlanInput<C>): Plan<C> {
  const perRepo = input.maxParallelPerRepo ?? Infinity;
  const load = new Map<string, number>();
  for (const r of input.running) load.set(r.repo, (load.get(r.repo) ?? 0) + 1);
  let free = input.maxParallel - input.running.length - (input.otherBusy ?? 0);
  const hadFree = free > 0;

  // Innerhalb eines Repos: kleinste effektive Wartemarke zuerst (Priorität und Alterung), dann älteste Issue-Nummer
  const now = input.now ? Date.parse(input.now) : 0;
  const mark = (c: C) => (c.waitingSince ? Date.parse(c.waitingSince) : now) - HEAD_START_MINUTES[c.kind ?? "check"] * 60_000;
  const queues = new Map<string, C[]>();
  for (const c of input.candidates) queues.set(c.repo, [...(queues.get(c.repo) ?? []), c]);
  const rank = input.priority
    ? [...new Set([...input.priority, ...input.repos].map(r => r.toLowerCase()))] : undefined;
  const age = (c: C) => c.createdAt ? Date.parse(c.createdAt) : Infinity;
  for (const q of queues.values()) q.sort((a, b) =>
    (rank ? age(a) - age(b) : mark(a) - mark(b)) || a.issue - b.issue);

  // Reihum-Reihenfolge der Repos, nur aus dauerhaften Daten (laufende Container, gespeicherte Startzeiten),
  // damit ein Neustart des Runners sie nicht verändert:
  // 1. wenigste laufende und in diesem Durchlauf schon eingeplante Jobs,
  // 2. am längsten nicht mehr bedient (nie bedient zuerst),
  // 3. Reihenfolge in der Config.
  const served = new Map<string, string>(Object.entries(input.lastStarted ?? {}));
  const order = (r: string) => { const i = input.repos.indexOf(r); return i < 0 ? Infinity : i; };
  const before = (a: string, b: string) => {
    if (rank) return rank.indexOf(a.toLowerCase()) < rank.indexOf(b.toLowerCase());
    const la = load.get(a) ?? 0, lb = load.get(b) ?? 0;
    if (la !== lb) return la < lb;
    const sa = served.get(a) ?? "", sb = served.get(b) ?? "";
    if (sa !== sb) return sa < sb;
    return order(a) < order(b);
  };

  const start: C[] = [];
  while (free > 0) {
    const ready = [...queues.keys()].filter((r) => queues.get(r)!.length > 0 && (load.get(r) ?? 0) < perRepo);
    if (ready.length === 0) break;
    const repo = ready.reduce((best, r) => (before(r, best) ? r : best));
    start.push(queues.get(repo)!.shift()!);
    load.set(repo, (load.get(repo) ?? 0) + 1);
    free--;
  }

  const waiting: Plan<C>["waiting"] = [];
  for (const [repo, rest] of queues) {
    for (const candidate of rest) {
      const reason = (load.get(repo) ?? 0) >= perRepo ? "repo-limit" : hadFree ? "next-round" : "global-limit";
      waiting.push({ candidate, reason });
    }
  }
  const spare = waiting.length ? 0 : Math.max(0, free);
  for (const candidate of input.blocked ?? []) waiting.push({ candidate, reason: "dependency" });
  return { start, waiting, spare };
}

/** Dauerhaft gespeicherte Wartemarken (dataDir/waiting-since.json), Schlüssel `repo#issue`. */
export type WaitingState = Record<string, { kind: JobKind; since: string }>;

/**
 * Fortschreiben der Wartemarken nach einem Durchlauf. Rein: der Runner liest/schreibt die Datei.
 * - Gleiche Art wie zuvor: Wartebeginn bleibt (auch über Neustarts, da aus der Datei).
 * - Neuer Auftrag oder Wechsel der Art (Phasenwechsel): Wartebeginn = jetzt, Einordnung nach der neuen Art.
 * - Kein Kandidat mehr (gestartet, Frage, geschlossen …): Eintrag fällt weg. Nur für Repos aus `seenRepos`;
 *   Repos, deren Abfrage in diesem Durchlauf fehlschlug, behalten ihre Einträge.
 */
export function trackWaiting(prev: WaitingState, candidates: Candidate[], now: string, seenRepos: string[]): WaitingState {
  const next: WaitingState = {};
  for (const [key, v] of Object.entries(prev)) if (!seenRepos.includes(repoOfKey(key))) next[key] = v;
  for (const c of candidates) {
    const key = jobKey(c), kind = c.kind ?? "check", old = prev[key];
    next[key] = old && old.kind === kind ? old : { kind, since: now };
  }
  return next;
}
