// Nur lesend: Herstellerstände gegen eine benannte Vergleichsbasis prüfen.
// Keine Aussage über laufende Installationen; kein Pull, Merge, Installer oder Dateischreibzugriff.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type SourceKind = 'fork-base' | 'build-pin' | 'reference-only' | 'template-only';
export type Source = { id: string; repository: string; ref: string; kind: SourceKind; baseline: string };
export type Api = (endpoint: string) => Promise<unknown>;
export type Status = 'current' | 'updates-available' | 'history-changed' | 'unknown';
export type Result = {
  id: string; repository: string; kind: SourceKind; status: Status;
  baseline: string | null; upstream: string | null; basisMeaning: string; baselineSource: 'manifest' | 'dockerfile' | 'explicit';
  ahead: number | null; behind: number | null; compareUrl: string | null;
  changedFiles: string[]; filesPossiblyIncomplete: boolean; message: string;
};
export type Report = { checkedAt: string; installationEvidence: false; notice: string; results: Result[] };

const SHA = /^[a-f0-9]{40}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const KINDS: SourceKind[] = ['fork-base', 'build-pin', 'reference-only', 'template-only'];
const NOTICE = 'Vergleichsstände/Kandidaten und Beobachtungsbasen, kein Installationsnachweis. Keine Änderungen ausgeführt.';
const MEANING: Record<SourceKind, string> = {
  'fork-base': 'Dokumentierte gemeinsame Basis des Factory-Forks; kein Nachweis des laufenden Runners.',
  'build-pin': 'Build-Pin dieses Arbeitsstands (gegebenenfalls Testkandidat); kein Nachweis des laufenden Images.',
  'reference-only': 'Reine Beobachtungsbasis; ursprünglicher Import-Commit und inhaltliche Gleichheit des eingebetteten Bestands sind unbekannt.',
  'template-only': 'Beobachtungsbasis der Vorlage für neue Projekte; bestehende Projekte werden dadurch nicht aktualisiert.',
};

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Ungültige Konfiguration führt vor dem ersten GitHub-Aufruf zum Abbruch. */
export function parseSources(value: unknown): Source[] {
  if (!object(value) || value.schemaVersion !== 1 || !Array.isArray(value.sources) || value.sources.length === 0 || value.sources.length > 20)
    throw new Error('Quellenverzeichnis fehlt oder ist ungültig.');
  const seen = new Set<string>();
  return value.sources.map((v: unknown) => {
    if (!object(v) || typeof v.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(v.id) || seen.has(v.id)
      || typeof v.repository !== 'string' || !REPO.test(v.repository)
      || typeof v.ref !== 'string' || !REF.test(v.ref) || v.ref.includes('..') || v.ref.includes('//') || v.ref.endsWith('/')
      || typeof v.kind !== 'string' || !KINDS.includes(v.kind as SourceKind)
      || typeof v.baseline !== 'string'
      || !(SHA.test(v.baseline) || (v.kind === 'build-pin' && v.baseline === 'dockerfile:MATT_SKILLS_REF')))
      throw new Error('Quellenverzeichnis enthält eine ungültige Quelle oder Vergleichsbasis.');
    seen.add(v.id);
    return { id: v.id, repository: v.repository, ref: v.ref, kind: v.kind as SourceKind, baseline: v.baseline };
  });
}

export function dockerfilePin(dockerfile: string): string {
  const lines = dockerfile.split(/\r?\n/).filter(l => /^\s*ARG\s+MATT_SKILLS_REF\b/.test(l));
  if (lines.length !== 1) throw new Error('Pocock-Pin fehlt oder ist mehrdeutig.');
  const match = lines[0].match(/^\s*ARG\s+MATT_SKILLS_REF=([a-f0-9]{40})\s*$/);
  if (!match) throw new Error('Pocock-Pin ist kein vollständiger Commit.');
  return match[1];
}

/** Liest ausschließlich bekannte REST-Endpunkte. Keine rohe gh-Ausgabe in Fehlern. */
export async function githubApi(endpoint: string): Promise<unknown> {
  if (!/^repos\/[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*\/(commits\/[A-Za-z0-9._%/-]+|compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40})$/.test(endpoint))
    throw new Error('Nicht erlaubter Lese-Endpunkt.');
  try {
    const text = execFileSync('gh', ['api', '--method', 'GET', endpoint], {
      encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' },
    });
    return JSON.parse(text);
  } catch { throw new Error('GitHub-Abfrage nicht verfügbar oder ungültig (Zugang, Netz, Limit oder Antwort prüfen).'); }
}

/** Die injizierte API macht alle Fehler- und Historienszenarien ohne Netz prüfbar. */
export async function checkSources(sources: Source[], api: Api, dockerfile: string, now = new Date(), pocockRef?: string): Promise<Report> {
  // Auch direkte Aufrufer erhalten dieselbe Validierung wie die CLI.
  const validated = parseSources({ schemaVersion: 1, sources });
  if (pocockRef !== undefined && (!SHA.test(pocockRef) || !validated.some(s => s.id === 'pocock' && s.kind === 'build-pin')))
    throw new Error('Expliziter Pocock-Vergleichsstand ist ungültig oder die Quelle fehlt.');
  const results: Result[] = [];
  for (const source of validated) {
    const explicit = source.id === 'pocock' && pocockRef !== undefined;
    const r: Result = { id: source.id, repository: source.repository, kind: source.kind, status: 'unknown',
      baseline: null, upstream: null, basisMeaning: MEANING[source.kind], ahead: null, behind: null,
      baselineSource: explicit ? 'explicit' : source.baseline === 'dockerfile:MATT_SKILLS_REF' ? 'dockerfile' : 'manifest',
      compareUrl: null, changedFiles: [], filesPossiblyIncomplete: false, message: '' };
    try {
      r.baseline = explicit ? pocockRef! : source.baseline === 'dockerfile:MATT_SKILLS_REF' ? dockerfilePin(dockerfile) : source.baseline;
      if (explicit) r.basisMeaning = 'Explizit übergebener Pocock-Vergleichsstand; Herkunft vom Aufrufer zu belegen, kein Installationsnachweis.';
      const head = await api(`repos/${source.repository}/commits/${encodeURIComponent(source.ref)}`);
      if (!object(head) || typeof head.sha !== 'string' || !SHA.test(head.sha)) throw new Error('head');
      r.upstream = head.sha;
      r.compareUrl = `https://github.com/${source.repository}/compare/${r.baseline}...${r.upstream}`;
      // Auch bei gleicher SHA vergleichen: Verfügbarkeit der Basis und Vergleichsantwort prüfen.
      const compare = await api(`repos/${source.repository}/compare/${r.baseline}...${r.upstream}`);
      if (!object(compare) || !count(compare.ahead_by) || !count(compare.behind_by)
        || !Array.isArray(compare.files) || compare.files.length > 300
        || !compare.files.every(f => object(f) && typeof f.filename === 'string' && f.filename.length > 0)
        || !['identical', 'ahead', 'behind', 'diverged'].includes(compare.status as string)) throw new Error('compare');
      const a = compare.ahead_by, b = compare.behind_by;
      if ((compare.status === 'identical' && (a !== 0 || b !== 0 || r.baseline !== r.upstream || compare.files.length !== 0))
        || (compare.status !== 'identical' && r.baseline === r.upstream)
        || (compare.status === 'ahead' && (a === 0 || b !== 0))
        || (compare.status === 'behind' && (a !== 0 || b === 0))
        || (compare.status === 'diverged' && (a === 0 || b === 0))) throw new Error('inconsistent');
      r.ahead = a; r.behind = b;
      r.changedFiles = compare.files.map(f => (f as { filename: string }).filename);
      r.filesPossiblyIncomplete = compare.files.length === 300;
      if (compare.status === 'identical') {
        r.status = 'current'; r.message = 'Keine neuen Commits gegenüber dieser Vergleichsbasis.';
      } else if (compare.status === 'ahead') {
        r.status = 'updates-available'; r.message = `${a} neue Commits; Änderungen vor Übernahme prüfen.`;
      } else {
        r.status = 'history-changed'; r.message = 'Herstellerhistorie ist zurückgesetzt oder abgewichen; keine automatische Übernahme.';
      }
    } catch {
      r.status = 'unknown';
      r.message = 'Vergleich nicht belastbar: Basis/Pin, GitHub-Zugang, Netz, API-Limit oder Antwort prüfen. Kein Aktualitätsnachweis.';
    }
    results.push(r);
  }
  return { checkedAt: now.toISOString(), installationEvidence: false, notice: NOTICE, results };
}

export const reportExitCode = (report: Report): number => report.results.some(r => r.status === 'unknown' || r.status === 'history-changed') ? 1 : 0;

export function formatReport(report: Report): string {
  const lines = [`Factory-Versionscheck – ${report.checkedAt}`, report.notice, ''];
  for (const r of report.results) {
    lines.push(`${r.repository}: ${r.status}`, r.basisMeaning, r.message,
      `Vergleichsbasis: ${r.baseline ?? 'unbekannt'}; Herstellerstand: ${r.upstream ?? 'unbekannt'}`);
    if (r.compareUrl) lines.push(r.compareUrl);
    if (r.changedFiles.length) {
      lines.push(`Gemeldete Dateien: ${r.changedFiles.length}${r.filesPossiblyIncomplete ? ' (GitHub-Limit erreicht; möglicherweise unvollständig)' : ''}`);
      // JSON-Quoting verhindert Steuerzeichen/Zeilenumbrüche aus fremden Dateinamen im Bericht.
      lines.push(...r.changedFiles.slice(0, 30).map(f => `  ${JSON.stringify(f)}`));
      if (r.changedFiles.length > 30) lines.push('  Weitere Dateinamen stehen im JSON-Bericht.');
    }
    lines.push('');
  }
  return lines.join('\n');
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  let json = false, pocockRef: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--pocock-ref' && pocockRef === undefined && SHA.test(args[i + 1] ?? '')) pocockRef = args[++i];
    else {
      console.error('Aufruf: node scripts/check-upstreams.ts [--json] [--pocock-ref <vollständige SHA>]'); return 2;
    }
  }
  try {
    const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
    const sources = parseSources(JSON.parse(readFileSync(resolve(root, 'upstream-sources.json'), 'utf8')));
    const dockerfile = readFileSync(resolve(root, 'image/Dockerfile'), 'utf8');
    const report = await checkSources(sources, githubApi, dockerfile, new Date(), pocockRef);
    console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
    return reportExitCode(report);
  } catch {
    console.error('Versionscheck unvollständig: Quellenverzeichnis oder Dockerfile fehlt/ist ungültig. Keine Änderungen ausgeführt.');
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
