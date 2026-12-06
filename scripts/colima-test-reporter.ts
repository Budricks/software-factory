// Nur freigegebene Metadaten, nie Testnamen, Meldungen, Istwerte oder rohe Stacks.
import { relative } from 'node:path';

const codes = ['ERR_ASSERTION', 'ERR_TEST_FAILURE', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_INVALID_ARG_VALUE',
  'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'ENOENT', 'EAGAIN', 'ENOMEM', 'EADDRINUSE', 'ECONNREFUSED', 'ETIMEDOUT', 'SIGKILL', 'SIGTERM'];
const types = ['testCodeFailure', 'testTimeoutFailure', 'testAborted', 'hookFailed', 'uncaughtException', 'unhandledRejection',
  'cancelledByParent', 'subtestsFailed', 'testProcessFailure'];
const locations = /^(?:runner|scripts|image\/openai(?:-worker)?)\/(?:[\w.-]+\/)*[\w.-]+\.test\.[cm]?[jt]s$/;
const countsKeys = ['tests', 'pass', 'fail', 'skipped', 'cancelled', 'todo'] as const;
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export const failureLimit = 20;

export function diagnostic(value: unknown) {
  const rec = value as Record<string, unknown> | null;
  if (rec?.kind === 'test-failure') {
    return { kind: rec.kind, file: typeof rec.file === 'string' && rec.file.length <= 160 && locations.test(rec.file) &&
      !rec.file.split('/').some(part => part === '..' || part === '.') ? rec.file : null,
      line: integer(rec.line) ? rec.line : null, assertionLine: integer(rec.assertionLine) ? rec.assertionLine : null, type: types.find(t => t === rec.type) ?? 'unbekannt',
      code: codes.find(c => c === rec.code) ?? 'unbekannt', hint: codes.find(c => c === rec.hint) ?? null } as const;
  }
  if (rec?.kind === 'test-summary') {
    const counts = rec.counts as Record<string, unknown> | null;
    if (counts && countsKeys.every(k => integer(counts[k])) && integer(rec.omitted) && integer(rec.durationMs)) {
      return { kind: rec.kind, counts: Object.fromEntries(countsKeys.map(k => [k, counts[k]])) as Record<typeof countsKeys[number], number>,
        omitted: rec.omitted, durationMs: rec.durationMs } as const;
    }
  }
}

export default async function* reporter(source: AsyncIterable<{ type: string; data: any }>) {
  let seen = 0;
  for await (const { type, data } of source) {
    if (type === 'test:fail' && ++seen <= failureLimit) {
      const error = data.details?.error;
      const cause = error?.cause ?? error;
      const explanation = `${cause?.message ?? ''}\n${cause?.stderr ?? ''}`;
      const hint = /read-only file system/i.test(explanation) ? 'EROFS' :
        /permission denied/i.test(explanation) ? 'EACCES' :
          codes.find(code => new RegExp(`\\b${code}\\b`).test(explanation));
      const sourceLine = typeof data.file === 'string' && typeof cause?.stack === 'string'
        ? cause.stack.split('\n').map((frame: string) => frame.split(`${data.file}:`)[1]?.match(/^(\d+):\d+/)?.[1]).find(Boolean)
        : undefined;
      yield JSON.stringify(diagnostic({ kind: 'test-failure', assertionLine: sourceLine ? Number(sourceLine) : null, file: data.file && relative(process.cwd(), data.file),
        line: data.line, type: error?.failureType, code: cause?.signal ?? cause?.code, hint })) + '\n';
    } else if (type === 'test:summary' && !data.file) {
      const { tests, passed, failed, skipped, cancelled, todo } = data.counts;
      const summary = diagnostic({ kind: 'test-summary', counts: { tests, pass: passed, fail: failed, skipped, cancelled, todo },
        durationMs: Math.round(data.duration_ms), omitted: Math.max(0, seen - failureLimit) });
      if (summary) yield JSON.stringify(summary) + '\n';
    }
  }
}
