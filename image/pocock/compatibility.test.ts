// Echte Factory-Schrittsteuerung, Fake Claude/GitHub, ausschließlich lokale Git-Repos.
// Belegt Integration und Abbruchlogik, nicht das Verhalten eines echten Modells.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bareRepo, fakeGh, git, IMAGE_BIN, REPO_ROOT, refOf, runEntrypoint } from '../openai/testkit.ts';

const inImage = process.env.FACTORY_POCOCK_IMAGE_TEST === '1';
const imageOnly = { skip: inImage ? false : 'Image-Nachweis: FACTORY_POCOCK_IMAGE_TEST=1 im getrennten Linux-Image erforderlich' };

test('Pocock: alle installierten Originaldateien entsprechen dem gegengelesenen Pin', imageOnly, () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, 'checksums.json'), 'utf8'));
  const dockerfile = readFileSync(join(REPO_ROOT, 'image/Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes(`ARG MATT_SKILLS_REF=${manifest.ref}`));
  for (const [file, hash] of Object.entries(manifest.files)) {
    const data = readFileSync(join('/home/pwuser/.claude/skills', file));
    assert.equal(createHash('sha256').update(data).digest('hex'), hash, file);
  }
  assert.equal(existsSync('/home/pwuser/.claude/skills/perfect-docs'), false, 'in-progress wird nicht installiert');
  for (const file of ['playbook.md', 'steps/implement.md', 'steps/implement-spec.md', 'steps/to-tickets.md', 'steps/finish.md']) {
    assert.equal(readFileSync(`/factory/workflows/pocock/${file}`, 'utf8'),
      readFileSync(join(REPO_ROOT, 'workflows/pocock', file), 'utf8'), `Factory-Override ${file}`);
  }
});

test('Pococks neuer Review-Diff erfasst Commit, Arbeitsbaum und unversionierte Dateien', () => {
  const d = mkdtempSync(join(tmpdir(), 'sf-review-diff-'));
  git(d, 'init', '-q', '-b', 'main');
  writeFileSync(join(d, 'bestehend.txt'), 'alt\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'Basis');
  const base = git(d, 'rev-parse', 'HEAD');
  git(d, 'checkout', '-qb', 'factory/7');
  writeFileSync(join(d, 'committed.txt'), 'committed\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'Umsetzung');
  writeFileSync(join(d, 'bestehend.txt'), 'Arbeitsbaum\n');
  writeFileSync(join(d, 'untracked.txt'), 'unversioniert\n');
  const diff = git(d, 'diff', '--merge-base', base);
  assert.match(diff, /committed.txt/); assert.match(diff, /Arbeitsbaum/);
  assert.equal(git(d, 'ls-files', '--others', '--exclude-standard'), 'untracked.txt');
});

for (const c of [
  { phase: 'build', mode: 'new', subs: 0, calls: ['tickets', 'implement-spec', 'finish'] },
  { phase: 'build', mode: 'new', subs: 2, calls: ['implement-spec', 'finish'] },
  { phase: 'build', mode: 'retry', subs: 2, calls: ['implement-spec', 'finish'] },
  { phase: 'build', mode: 'rework', subs: 2, calls: ['implement', 'finish'] },
  { phase: 'build', mode: 'changes', subs: 2, calls: ['implement', 'finish'] },
  { phase: 'build', mode: 'new', subs: 0, stop: 'question', calls: ['tickets'] },
  { phase: 'build', mode: 'new', subs: 2, stop: 'failed', calls: ['implement-spec'] },
  { phase: 'build', mode: 'rework', subs: 2, red: true, calls: ['implement', 'finish'] },
  { phase: 'check', mode: 'new', subs: 0, calls: ['phase'] },
  { phase: 'accept', mode: 'new', subs: 0, calls: ['phase'] },
]) {
  test(`Pocock-Entrypoint ${c.phase}/${c.mode}, Tickets=${c.subs}, Stop=${c.stop ?? c.red ?? '-'}: ${c.calls.join(' → ')}`, imageOnly, async () => {
    const d = mkdtempSync(join(tmpdir(), 'sf-pocock-'));
    const work = join(d, 'work'), home = join(d, 'home');
    for (const p of [work, home]) mkdirSync(p);
    writeFileSync(join(work, 'prompt.md'), 'LOKALER TESTAUFTRAG – Spec #7');
    const bare = bareRepo(d, { '.factory/setup.json': JSON.stringify({ checks: { probe: c.red ? 'exit 1' : 'test -f hallo.txt' } }) });
    const base = refOf(bare, 'refs/heads/main');
    const gh = fakeGh(d, bare);
    const ghPath = join(gh.bin, 'gh');
    writeFileSync(ghPath, readFileSync(ghPath, 'utf8').replace('*totalCount*) echo 0', `*totalCount*) echo ${c.subs}`));
    // Modellantworten sind Skripte, keine KI-Qualitätsprobe. Echter verify/report, nur gh ist ein Nachbau.
    writeFileSync(join(gh.bin, 'claude'), `#!/usr/bin/env bash
set -euo pipefail
P="$2"
case "$P" in
  /to-tickets*) kind=tickets ;;
  /implement-spec*) kind=implement-spec ;;
  /implement*) kind=implement ;;
  *"Abschluss des Bau-Laufs"*) kind=finish ;;
  *) kind=phase ;;
esac
echo "$kind" >> '${d}/calls'
printf '%s' "$P" > '${d}/prompt-'"$kind"
if [ '${c.stop ?? ''}' != '' ]; then
  if [ '${c.stop ?? ''}' = question ]; then factory-report question 'Unklar' --question 'Testfrage' >/dev/null
  else factory-report failed 'Testfehler' >/dev/null; fi
elif [ "$kind" = implement-spec ] || [ "$kind" = implement ]; then
  echo hallo > hallo.txt
  git add hallo.txt
  git commit -qm Umsetzung
  git push -qu origin "$BRANCH"
elif [ "$kind" = finish ]; then
  if factory-verify >/dev/null; then
    gh pr ready https://github.com/a/b/pull/1
    factory-report built 'Nachbau grün' --pr https://github.com/a/b/pull/1 >/dev/null
  else
    factory-report failed 'Pflichtprüfung rot' >/dev/null
  fi
fi
echo '{"type":"result","result":"Nachbau","num_turns":1}'
`);
    chmodSync(join(gh.bin, 'claude'), 0o755);
    const r = await runEntrypoint({ PATH: `${gh.bin}:${IMAGE_BIN}:${process.env.PATH}`, HOME: home, FACTORY_WORK: work,
      REPO: 'a/b', ISSUE: '7', BRANCH: 'factory/7', MODEL: 'fake-no-api', PHASE: c.phase, MODE: c.mode, WORKFLOW: 'pocock' });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(readFileSync(join(d, 'calls'), 'utf8').trim().split('\n'), c.calls);
    assert.equal(refOf(bare, 'refs/heads/main'), base, 'Standardzweig unverändert');
    assert.equal(gh.violations(), '', 'kein Merge oder Spec-Eingriff');
    for (const k of c.calls.filter(k => ['implement', 'implement-spec'].includes(k))) {
      const prompt = readFileSync(join(d, `prompt-${k}`), 'utf8');
      assert.ok(prompt.includes(base), 'Reviewbasis als aufgelöster SHA');
      assert.ok(!prompt.includes('$FACTORY_REVIEW_BASE') && !prompt.includes('$ISSUE'));
      assert.match(prompt, /nicht.*als bereit markieren/);
    }
    if (c.stop || c.red) {
      assert.equal(JSON.parse(readFileSync(join(work, 'status.json'), 'utf8')).status, c.stop ?? 'failed');
      assert.ok(!gh.calls().some(s => s.startsWith('pr ready')));
    } else if (c.phase === 'build') {
      const verify = JSON.parse(readFileSync(join(work, 'verify.json'), 'utf8'));
      assert.equal(verify.ok, true);
      assert.equal(verify.sha, refOf(bare, 'refs/heads/factory/7'));
      assert.equal(JSON.parse(readFileSync(join(work, 'status.json'), 'utf8')).status, 'accepting', 'Bau ist keine Abnahme');
    }
    if (c.phase === 'accept' || c.phase === 'check') assert.equal(refOf(bare, 'refs/heads/factory/7'), '', 'Prüfphase pusht nichts');
  });
}
