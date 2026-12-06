// Ausschließlich ein Simulator: keine Netzwerk-Clients, SDKs oder Docker-/Cloud-Befehle.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { servingPlan, type SnapshotFile } from './snapshot.ts';

export const MAX_RUNTIME_MS = 4 * 60 * 60_000;
export const SAVE_WINDOW_MS = 5 * 60_000;
type Activity = 'job' | 'request' | 'test';
type Outcome = 'ok' | 'test_error' | 'timeout' | 'error';
type Entry = {
  runId: string; podId: string; stage: 'starting' | 'ready' | 'draining' | 'saved' | 'stopping' | 'stopped';
  startedAt: number; lastAt: number; deadline: number; stopConfirmedAt: number | null;
  cancelRequested: boolean; deadlineMissed: boolean; active: { id: string; kind: Activity }[];
  snapshotBytesRead: number | null; outcome: Outcome | null; totalTokens: number | null; detail: string | null;
};

// Journal nur auf privater lokaler Disk. Atomarer, exklusiver Link publiziert genau eine Revision;
// konkurrierende Prozesse lesen bei EEXIST neu. Ein Absturz hinterlässt höchstens eine ignorierte .tmp-Datei,
// keine Sperre und keinen separaten (nicht journalisierten) Start-/Stop-Effekt.
export class Controller {
  readonly journal: string;
  readonly clock: () => number;
  constructor(journal: string, clock: () => number = Date.now) {
    this.journal = journal;
    this.clock = clock;
    mkdirSync(journal, { recursive: true, mode: 0o700 });
  }

  private read(): { seq: number; entry: Entry | null } {
    const names = readdirSync(this.journal).filter(n => /^\d{12}\.json$/.test(n)).sort();
    if (!names.length) return { seq: 0, entry: null };
    const name = names.at(-1)!;
    if (Number(name.slice(0, 12)) !== names.length) throw new Error('Journal unvollständig.');
    return { seq: names.length, entry: JSON.parse(readFileSync(join(this.journal, name), 'utf8')) };
  }

  state() { return this.read().entry; }

  private update(change: (entry: Entry | null, now: number) => Entry): Entry {
    for (let attempts = 0; attempts < 100; attempts++) {
      const { seq, entry } = this.read();
      const now = Math.max(this.clock(), entry?.lastAt ?? 0);
      const next = change(entry, now);
      // Auch idempotente Aufrufe bestätigen die Persistenz einer eventuell gerade publizierten Revision.
      const dir = openSync(this.journal, 'r');
      try {
        if (next === entry) { fsyncSync(dir); return next; }
        next.lastAt = now;
        const tmp = join(this.journal, `.${randomUUID()}.tmp`);
        const fd = openSync(tmp, 'wx', 0o600);
        try {
          try { writeFileSync(fd, JSON.stringify(next) + '\n'); fsyncSync(fd); }
          finally { closeSync(fd); }
          const dest = join(this.journal, `${String(seq + 1).padStart(12, '0')}.json`);
          try { linkSync(tmp, dest); } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
            throw e;
          }
          fsyncSync(dir);
          return next;
        } finally { unlinkSync(tmp); }
      } finally { closeSync(dir); }
    }
    throw new Error('Journal ist belegt; Zustand neu lesen und erneut versuchen.');
  }

  private owned(podId: string, change: (s: Entry, now: number) => Entry): Entry {
    return this.update((s, now) => {
      if (!s || s.podId !== podId) throw new Error('Fremde oder unbekannte Pod-ID.');
      return change(s, now);
    });
  }

  start(runId: string) {
    return this.update((s, now) => {
      if (s) {
        if (s.runId !== runId) throw new Error('Dieses Journal ist bereits einem anderen Lauf zugeordnet.');
        return s;
      }
      return { runId, podId: `sim-${randomUUID()}`, stage: 'starting', startedAt: now, lastAt: now, deadline: now + MAX_RUNTIME_MS,
        stopConfirmedAt: null, cancelRequested: false, deadlineMissed: false, active: [], snapshotBytesRead: null,
        outcome: null, totalTokens: null, detail: null };
    });
  }

  async ready(podId: string, snapshot: string, local: string, fixtureManifest?: SnapshotFile[]) {
    const { bytesRead } = await servingPlan(snapshot, local, fixtureManifest);
    return this.owned(podId, (s, now) => {
      if (s.stage === 'ready' && now < s.deadline - SAVE_WINDOW_MS) return s;
      if (s.stage !== 'starting' || now >= s.deadline - SAVE_WINDOW_MS) throw new Error('Bereitschaft nicht mehr zulässig.');
      return { ...s, stage: 'ready', snapshotBytesRead: bytesRead };
    });
  }

  begin(podId: string, kind: Activity): string {
    const id = randomUUID();
    this.owned(podId, (s, now) => {
      if (s.stage !== 'ready' || now >= s.deadline - SAVE_WINDOW_MS) throw new Error('Es wird keine neue Aktivität angenommen.');
      if (kind === 'job' && s.active.some(a => a.kind === 'job')) throw new Error('Nur ein Job pro GPU-Worker.');
      return { ...s, active: [...s.active, { id, kind }] };
    });
    return id;
  }

  // Freigabe erst nach tatsächlich beobachtetem Abschluss. Beim Neustart dürfen alte Leases nicht blind verfallen.
  end(podId: string, id: string) {
    return this.owned(podId, s => s.active.some(a => a.id === id) ? { ...s, active: s.active.filter(a => a.id !== id) } : s);
  }

  drain(podId: string) {
    return this.owned(podId, s => s.stage === 'starting' || s.stage === 'ready' ? { ...s, stage: 'draining' } : s);
  }

  tick(podId: string, abort?: AbortController) {
    const state = this.owned(podId, (s, now) => {
      if (s.stage === 'stopped') return s;
      if (now < s.deadline - SAVE_WINDOW_MS) return s;
      const stage = s.stage === 'ready' || s.stage === 'starting' ? 'draining' : s.stage;
      const deadlineMissed = s.deadlineMissed || now >= s.deadline;
      return s.cancelRequested && s.stage === stage && s.deadlineMissed === deadlineMissed ? s
        : { ...s, stage, cancelRequested: true, deadlineMissed };
    });
    // Erst die Anforderung dauerhaft publizieren, dann den lokalen Besitzer signalisieren.
    // Der Besitzer meldet Ende erst nach beobachtetem Request-/Prozessende.
    if (state.cancelRequested && state.stage !== 'stopped') abort?.abort();
    return state;
  }

  save(podId: string, outcome: Outcome, totalTokens: number | null = null, detail: string | null = null) {
    return this.owned(podId, s => {
      if (['saved', 'stopping', 'stopped'].includes(s.stage)) return s;
      if (s.stage !== 'draining' || s.active.length) throw new Error('Sicherung gesperrt: nicht im Drain oder noch aktiv.');
      return { ...s, stage: 'saved', outcome, totalTokens, detail };
    });
  }

  stop(podId: string) {
    return this.owned(podId, s => {
      if (s.stage === 'stopped' || s.stage === 'stopping') return s;
      if (s.stage !== 'saved' || s.active.length) throw new Error('Stop gesperrt: Sicherung fehlt oder noch aktiv.');
      return { ...s, stage: 'stopping' };
    });
  }

  confirmStop(podId: string) {
    return this.owned(podId, (s, now) => {
      if (s.stage === 'stopped') return s;
      if (s.stage !== 'stopping') throw new Error('Keine begonnene simulierte Abschaltung.');
      return { ...s, stage: 'stopped', stopConfirmedAt: now, deadlineMissed: s.deadlineMissed || now >= s.deadline };
    });
  }

  deleteVolume(): never { throw new Error('Volume-Löschung ausnahmslos verboten.'); }
}

export function costReport(s: Entry) {
  return { mode: 'simulation', gpu: { simulatedMs: s.stopConfirmedAt === null ? null : s.stopConfirmedAt - s.startedAt, actualMs: null, usd: null },
    storage: { snapshotBytesRead: s.snapshotBytesRead, realVolumeReadBytes: null, usd: null }, tokens: { total: s.totalTokens, usd: null },
    deadlineMissed: s.deadlineMissed, costCapGuaranteed: false };
}
