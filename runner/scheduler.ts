// Fairer Planer: verteilt freie Agent-Plätze reihum über alle Repositories.
// Rein und deterministisch: kein Docker, kein GitHub, keine Uhr. Der Runner sammelt erst die startfähigen
// Aufträge aller Repos ein, fragt dann den Planer und startet genau die Aufträge aus `start`.

/** Ein startfähiger Auftrag. Der Runner hängt eigene Felder an (z. B. Phase, Startfunktion); der Planer reicht sie durch. */
export type Candidate = { repo: string; issue: number };
/** Ein laufender Job (Container), zählt gegen globales und Projektlimit. */
export type RunningJob = { repo: string; issue: number };
/** Warum ein Kandidat in diesem Durchlauf nicht startet. */
export type WaitReason = "global-limit" | "repo-limit";

export type PlanInput<C extends Candidate> = {
  /** Konfigurierte Repositories; ihre Reihenfolge entscheidet nur bei vollständigem Gleichstand. */
  repos: string[];
  /** Startfähige Aufträge, je Repo in gewünschter Reihenfolge (älteste zuerst). */
  candidates: C[];
  running: RunningJob[];
  /** Weitere belegte globale Plätze ohne Repo (z. B. ein laufender Verbesserungs-Lauf). */
  otherBusy?: number;
  maxParallel: number;
  /** Höchstens so viele gleichzeitige Jobs je Repo. Nicht gesetzt: nur das globale Limit gilt. */
  maxParallelPerRepo?: number;
  /** Letzter Jobstart je Repo (ISO-Zeit, dauerhaft gespeichert). Bei Gleichstand kommt das am längsten nicht bediente Repo dran. */
  lastStarted?: Record<string, string>;
};

export type Plan<C extends Candidate> = { start: C[]; waiting: { candidate: C; reason: WaitReason }[] };

export function plan<C extends Candidate>(input: PlanInput<C>): Plan<C> {
  const perRepo = input.maxParallelPerRepo ?? Infinity;
  const load = new Map<string, number>();
  for (const r of input.running) load.set(r.repo, (load.get(r.repo) ?? 0) + 1);
  let free = input.maxParallel - input.running.length - (input.otherBusy ?? 0);

  const queues = new Map<string, C[]>();
  for (const c of input.candidates) queues.set(c.repo, [...(queues.get(c.repo) ?? []), c]);

  // Reihum-Reihenfolge der Repos, nur aus dauerhaften Daten (laufende Container, gespeicherte Startzeiten),
  // damit ein Neustart des Runners sie nicht verändert:
  // 1. wenigste laufende und in diesem Durchlauf schon eingeplante Jobs,
  // 2. am längsten nicht mehr bedient (nie bedient zuerst),
  // 3. Reihenfolge in der Config.
  const served = new Map<string, string>(Object.entries(input.lastStarted ?? {}));
  const order = (r: string) => { const i = input.repos.indexOf(r); return i < 0 ? Infinity : i; };
  const before = (a: string, b: string) => {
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
      waiting.push({ candidate, reason: (load.get(repo) ?? 0) >= perRepo ? "repo-limit" : "global-limit" });
    }
  }
  return { start, waiting };
}
