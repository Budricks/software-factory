import assert from 'node:assert/strict';
import test from 'node:test';
import { activeFactory, containerArgs, guard, proveWave, type Sample } from './colima-load.ts';

const GiB = 2 ** 30;
const sample: Sample = {
  mac: { bytes: 64 * GiB, cores: 16, freeListBytes: 32 * GiB, pressure: 1, swapOut: 7, cpu: [100, 70] },
  vm: { bytes: 29_365_805_056, cores: 8, availableBytes: 24 * GiB, pressure: 0, swapOut: 6, oom: 0, cpu: [100, 80], boot: 'boot' },
  containers: [],
};

test('Vorprüfung schließt bei Last, Speicherdruck, fehlender Reserve, VM-Wechsel und neuen OOM/Swap-Ereignissen', () => {
  assert.doesNotThrow(() => guard(sample, sample, 8));
  for (const vm of [{ availableBytes: 22 * GiB }, { pressure: 2 }, { oom: 1 }, { swapOut: 7 }, { boot: 'andere VM' }]) {
    assert.throws(() => guard({ ...sample, vm: { ...sample.vm, ...vm } }, sample, 8));
  }
  for (const mac of [{ pressure: 2 }, { swapOut: 8 }]) {
    assert.throws(() => guard({ ...sample, mac: { ...sample.mac, ...mac } }, sample, 8));
  }
  for (const Labels of ['software-factory=1,sf.repo=a/b', 'sf.improve=1', 'sf.netcheck=1']) {
    assert.throws(() => guard({ ...sample, containers: [{ ID: 'a', Names: 'job', Labels, State: 'paused' }] }, sample, 8), /Factory/);
  }
  assert.equal(activeFactory({ name: 'sf-improve' }), true);
  assert.equal(activeFactory({ name: 'sf-preview-x', 'sf.preview': '1' }), false);
});

test('Containervertrag: nur lokales Image, kein Netz/Hostmount/Entrypoint, begrenzte Ressourcen', () => {
  const id = `sha256:${'a'.repeat(64)}`;
  const args = containerArgs(id, 'token', 'sf-load-token-1', false);
  for (const flag of ['--pull=never', '--read-only', '--network=none', '--cap-drop=ALL', '--memory=2560m', '--memory-swap=2560m', '--pids-limit=4096', '--user=1001:1001']) assert.ok(args.includes(flag), flag);
  assert.ok(args.includes(id));
  // Das Archiv und die temporären gh/Claude-Attrappen liegen auf demselben Mount.
  // Docker darf dafür nicht implizit noexec einsetzen; nosuid und nodev bleiben Pflicht.
  for (const probe of [false, true]) {
    const argv = containerArgs(id, 'token', 'sf-load-token-1', probe);
    assert.equal(argv[argv.indexOf('--tmpfs') + 1], '/tmp:rw,nosuid,nodev,exec,size=768m,mode=1777');
  }
  assert.ok(!args.some(a => /^(--volume|--mount|--env|-v$|-e$)/.test(a)));
});

test('Welle zählt nur eindeutige erfolgreiche Jobs mit überlappender Arbeit und vollständiger Messung', () => {
  const job = { start: 1000, end: 12000, tests: { tests: 200, pass: 199, fail: 0, skipped: 1 }, cpuUsec: 20,
    memoryPeak: 1024, pidsPeak: 64, oom: 0, memoryHits: 0, pidsHits: 0, syntheticJobs: 1 };
  const wave = [{ id: 'a', ...job }, { id: 'b', ...job, start: 3000 }];
  assert.equal(proveWave(wave, 2), 9000);
  for (const patch of [{ start: 12001 }, { id: 'a' }, { oom: 1 }, { memoryHits: 1 }, { pidsHits: 1 }, { memoryPeak: null }, { syntheticJobs: 0 }, { tests: { ...job.tests, fail: 1 } }]) {
    assert.throws(() => proveWave([wave[0], { ...wave[1], ...patch }], 2));
  }
});

import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { parseVM, parseMac, runWave, watch, requireHostWindow, isolatedDocker, main } from './colima-load.ts';

test('Betreibermessung: Freiliste ist keine Hostreserve; separate Entscheidung und volles Gastbudget', () => {
  const mac = { ...parseMac('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10892.\nPages inactive: 1859986.\nFile-backed pages: 1437243.\nSwapouts: 7.', '1', 64 * GiB, []), cores: 16 };
  const base = { ...sample, mac, vm: { ...sample.vm, availableBytes: 25577336 * 1024 } };
  assert.equal(mac.freeListBytes, 10892 * 16384);
  assert.throws(() => requireHostWindow(false), /Hostreserve nicht quantifizierbar/);
  assert.doesNotThrow(() => requireHostWindow(true));
  for (const n of [0, 1, 2, 4, 8]) assert.doesNotThrow(() => guard(base, base, n));
  assert.throws(() => guard({ ...base, vm: { ...base.vm, availableBytes: 23 * GiB - 1 } }, base, 8), /VM-RAM-Reserve/);
  assert.throws(() => guard({ ...base, vm: { ...base.vm, availableBytes: 3 * GiB - 1 } }, base, 0), /VM-RAM-Reserve/);
  assert.throws(() => guard({ ...base, mac: { ...mac, pressure: 2 } }, base, 0), /Speicherdruck/);
  assert.throws(() => guard({ ...base, mac: { ...mac, swapOut: 8 } }, base, 0), /Swap/);
  assert.throws(() => guard({ ...base, containers: [{ ID: 'a', Names: 'sf-155', Labels: 'software-factory=1', State: 'running' }] }, base, 8), /Factory/);
});

test('Docker-Client: ein privates leeres Config-Verzeichnis für Create, Attach, Messung und Cleanup', async t => {
  let config = '';
  const calls: string[] = [];
  const socket = '/fictional/colima/docker.sock';
  const archive = Buffer.from('Testarchiv');
  const cli = isolatedDocker(socket, async (bin, args, timeout, input) => {
    assert.equal(bin, 'docker');
    assert.equal(args[0], '--config');
    config ||= args[1];
    assert.deepEqual(args.slice(0, 4), ['--config', config, '--host', `unix://${socket}`]);
    assert.equal(statSync(config).mode & 0o777, 0o700);
    assert.deepEqual(JSON.parse(readFileSync(join(config, 'config.json'), 'utf8')), {});
    calls.push(args[4]);
    if (args[4] === 'start') { assert.equal(input, archive); assert.equal(timeout, 30_000); }
    if (args[4] === 'rm') throw new Error('simulierter Cleanup-Fehler');
    return Buffer.from('ok');
  });
  t.after(() => cli.close());
  for (const verb of ['image', 'ps', 'create', 'logs', 'exec', 'inspect']) await cli.run([verb]);
  await cli.run(['start', '-ai', 'id'], 30_000, archive);
  await assert.rejects(cli.run(['rm', '-f', 'id']), /Cleanup-Fehler/);
  assert.deepEqual(calls, ['image', 'ps', 'create', 'logs', 'exec', 'inspect', 'start', 'rm']);
  cli.close();
  assert.equal(existsSync(config), false);
});

test('Messquellen: macOS-Freilisten und Linux-VM-Zähler; fehlende PSI-Daten sind kein Nullwert', () => {
  const mac = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\nPages speculative: 50.\nSwapouts: 9.';
  assert.equal(parseMac(mac, '1', 64 * GiB, []).freeListBytes, 100 * 16384);
  assert.throws(() => parseMac(mac, '', 64 * GiB, []), /pressure/);
  const vm = '0fa829ab-aec3-447e-8130-4ebb93e8e676\nMemTotal: 28677544 kB\nMemAvailable: 24000000 kB\nfull avg10=0.10 avg60=0.00 avg300=0.00 total=1\npswpout 7\noom_kill 0\ncpu  10 0 5 80 3 0 0 2 0 0\ncpu0 10 0 5 80 3 0 0 2 0 0';
  assert.deepEqual(parseVM(vm).cpu, [100, 80]);
  assert.equal(parseVM(vm).cores, 1);
  assert.throws(() => parseVM(vm.replace('full', 'some')), /PSI/);
  assert.throws(() => parseVM(vm.replace('oom_kill', 'unknown')), /oom_kill/);
});

test('Docker-Ereigniskanal erfasst einen kurzlebigen Factory-Start zwischen zwei Stichproben und einen Streamverlust', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-event-'));
  let send: ((line: string) => void) | undefined;
  const server = createServer((_req, res) => { res.writeHead(200); res.flushHeaders(); send = line => res.write(line + '\n'); });
  const socket = join(dir, 'socket');
  await new Promise<void>(ok => server.listen(socket, ok));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const watcher = await watch(socket);
  t.after(() => watcher.close());
  const event = (attrs: object) => JSON.stringify({ Type: 'container', Actor: { Attributes: attrs } });
  send!(event({ name: 'preview', 'sf.preview': '1' }));
  await setImmediate();
  assert.doesNotThrow(watcher.check);
  send!(event({ name: 'schneller-job', 'software-factory': '1' }));
  for (let i = 0; i < 50; i++) {
    await new Promise(ok => setTimeout(ok, 5));
    try { watcher.check(); } catch (e) { assert.match(String(e), /schneller-job/); break; }
  }
  assert.throws(watcher.check, /schneller-job/);
  const second = await watch(socket);
  second.close();
  for (let i = 0; i < 50; i++) {
    await new Promise(ok => setTimeout(ok, 5));
    try { second.check(); } catch { break; }
  }
  assert.throws(second.check, /Eventstream/);
});

test('Wellenablauf mit Attrappe: eigene IDs, Startbarriere, keine Freigabe nach erkanntem Factory-Start', async () => {
  for (const interrupt of ['nein', 'vor Attach', 'vor Barriere']) {
    let call = 0;
    const ids: string[] = [];
    const evidence: NonNullable<Parameters<typeof runWave>[7]> = [];
    const log: string[][] = [];
    const resolves = new Map<string, (text: string) => void>();
    const raw = { start: 1000, end: 5000, tests: { tests: 2, fail: 0, pass: 1, skipped: 1 }, cpuUsec: 100,
      memoryPeak: 100, pidsPeak: 5, oom: 0, memoryHits: 0, pidsHits: 0, syntheticJobs: 1 };
    const result = runWave({
      check: () => {
        if ((interrupt === 'vor Attach' && call === 3) || (interrupt === 'vor Barriere' && resolves.size === 2)) throw new Error('Factory-Start');
      },
      pause: async () => {},
      snapshot: async () => {
        const cpu = [100 + ++call * 10, 70 + call * 8];
        return { ...sample, mac: { ...sample.mac, cpu }, vm: { ...sample.vm, cpu } };
      },
      attach: id => new Promise(ok => resolves.set(id, ok)),
      docker: async args => {
        log.push(args);
        if (args[0] === 'create') return String(log.filter(a => a[0] === 'create').length).repeat(64);
        if (args[0] === 'logs') { assert.equal(resolves.size, 2); return 'bereit'; }
        if (args[0] === 'exec') { resolves.get(args[1])!(`bereit\n${JSON.stringify(raw)}`); return ''; }
        assert.equal(args[0], 'inspect');
        return JSON.stringify({ Status: 'exited', ExitCode: 0, OOMKilled: false });
      },
    }, `sha256:${'a'.repeat(64)}`, 'token', 2, sample, () => {}, ids, evidence);
    if (interrupt !== 'nein') {
      await assert.rejects(result, /Factory-Start/);
      assert.equal(log.filter(a => a[0] === 'exec').length, 0);
      assert.equal(log.filter(a => a[0] === 'inspect').length, interrupt === 'vor Barriere' ? 2 : 0);
      assert.deepEqual(evidence.map(j => j.id), ids);
      assert.ok(evidence.every(j => j.result === undefined && j.status === (interrupt === 'vor Attach' ? 'nicht nachgewiesen' : 'unterbrochen')));
    } else {
      const wave = await result;
      assert.equal(wave.concurrent, 2);
      assert.equal(wave.overlapMs, 4000);
    }
    assert.equal(ids.length, 2);
  }
});

test('CLI-Abschluss entfernt private Docker-Konfiguration nach Cleanup und erhält partielle Wellen im JSON', async t => {
  for (const mode of ['ohne Zustimmung', 'Factory-Start', 'Cleanup-Fehler', 'gemischte Welle', 'Wellenabbruch']) await t.test(mode, async t => {
    const home = mkdtempSync(join(tmpdir(), 'sf-load-cli-test-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const personal = '{"proxies":{"default":{"httpProxy":"http://test:synthetisch@invalid"}}}\n';
    const personalConfig = join(home, 'config.json');
    writeFileSync(personalConfig, personal);
    const socket = '/fake/factory/docker.sock', sha = 'a'.repeat(40), image = `sha256:${'b'.repeat(64)}`;
    const out = join(home, 'report');
    const boot = '0fa829ab-aec3-447e-8130-4ebb93e8e676';
    const raw = { start: 1000, end: 5000, tests: { tests: 263, pass: 262, fail: 0, skipped: 1 }, cpuUsec: 100,
      memoryPeak: 100, pidsPeak: 5, oom: 0, memoryHits: 0, pidsHits: 0, syntheticJobs: 1 };
    const containers = new Map<string, { ID: string; Names: string; Labels: string; State: string }>();
    const pending = new Map<string, { ok: (b: Buffer) => void; fail: (e: Error) => void }>();
    const removed: string[] = [];
    let config = '', snapshots = 0, made = 0, started = 0, watcherClosed = false;
    await main(['--socket', socket, '--sha', sha, '--image', image, '--out', out, '--isolated-window',
      ...(mode === 'ohne Zustimmung' ? [] : ['--accept-unquantified-host-reserve'])], {
      resolveSocket: () => socket,
      watch: async () => ({ check: () => {}, close: () => { watcherClosed = true; } }),
      pause: async () => {},
      readMac: async () => ({ ...sample.mac, cpu: [100 + snapshots * 10, 70 + snapshots * 9] }),
      command: async (bin, args) => {
        const reply = (value: string | object) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
        if (bin === 'git') return reply(args[0] === 'rev-parse' ? sha : '');
        if (bin === 'colima') {
          snapshots++;
          return reply(`${boot}\nMemTotal: 28677544 kB\nMemAvailable: 25577336 kB\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\npswpout 7\noom_kill 0\ncpu  ${20 + snapshots} 0 0 ${80 + snapshots * 9} 0 0 0 0\n${'cpu0 0\n'.repeat(8)}`);
        }
        assert.equal(bin, 'docker');
        config ||= args[1];
        assert.notEqual(config, home);
        assert.deepEqual(args.slice(0, 4), ['--config', config, '--host', `unix://${socket}`]);
        assert.equal(readFileSync(join(config, 'config.json'), 'utf8'), '{}\n');
        const [verb, ...params] = args.slice(4);
        switch (verb) {
          case 'image': return reply([{ Id: image, Config: {} }]);
          case 'ps': {
            if (params.some(s => s.startsWith('label='))) return reply([...containers.values()].map(c => JSON.stringify(c)).join('\n'));
            if (made && !['gemischte Welle', 'Wellenabbruch'].includes(mode)) return reply({ ID: 'f'.repeat(64), Names: 'sf-real', Labels: 'software-factory=1', State: 'running' });
            return reply('');
          }
          case 'create': {
            const ID = String(++made).repeat(64);
            containers.set(ID, { ID, Names: params[params.indexOf('--name') + 1], Labels: params[params.indexOf('--label') + 1], State: 'created' });
            return reply(ID);
          }
          case 'start': {
            started++;
            const id = params[1];
            if (containers.get(id)?.Names.endsWith('-probe')) return reply({ boot, node: 'v26', arch: 'arm64', tmpExec: true });
            return new Promise((ok, fail) => pending.set(id, { ok, fail }));
          }
          case 'logs': {
            if (params[0] !== '--tail') return reply('bereit');
            const summary = { kind: 'test-summary', counts: { tests: 270, pass: 260, fail: 9, skipped: 1, cancelled: 0, todo: 0 }, omitted: 0, durationMs: 6099 };
            return reply(['bereit', 'UNGEFILTERTER PROXY', JSON.stringify({ kind: 'test-failure', file: 'runner/main.test.ts',
              line: 17, type: 'testCodeFailure', code: 'EROFS', secret: 'UNGEFILTERTER PROXY' }), JSON.stringify(summary)].join('\n'));
          }
          case 'exec': {
            const id = params[0];
            if (id.startsWith('2') && mode === 'gemischte Welle') pending.get(id)!.ok(reply(`bereit\n${JSON.stringify(raw)}`));
            else if (id.startsWith('3')) pending.get(id)!.fail(new Error('Tests fehlgeschlagen'));
            return reply('');
          }
          case 'inspect': return reply({ Status: 'exited', ExitCode: params.at(-1)?.startsWith('2') ? 0 : 1, OOMKilled: false });
          case 'rm': {
            assert.ok(params.slice(1).every(id => containers.has(id)));
            if (mode === 'Cleanup-Fehler') throw new Error('rm fehlgeschlagen');
            if (params.length === 3) {
              const saved = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
              assert.equal(saved.stages[0].waves[0].jobs.length, 2);
            }
            for (const id of params.slice(1)) { containers.delete(id); removed.push(id); }
            return reply('');
          }
          default: throw new Error(`Unerwarteter Docker-Aufruf: ${verb}`);
        }
      },
    });
    const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
    assert.ok(config);
    assert.equal(existsSync(config), false);
    assert.equal(watcherClosed, true);
    assert.equal(readFileSync(personalConfig, 'utf8'), personal);
    if (['gemischte Welle', 'Wellenabbruch'].includes(mode)) {
      assert.equal(report.status, 'nicht bestanden');
      const wave = report.stages[0].waves[0];
      assert.equal(wave.result, undefined);
      assert.deepEqual(wave.jobs.map(j => [j.id[0], j.status]), [['2', mode === 'gemischte Welle' ? 'bestanden' : 'unterbrochen'], ['3', 'nicht bestanden']]);
      if (mode === 'gemischte Welle') assert.deepEqual(wave.jobs[0].result.tests, raw.tests);
      else assert.equal(wave.jobs[0].diagnostics.failures[0].code, 'EROFS');
      assert.equal(wave.jobs[1].diagnostics.summary.counts.fail, 9);
      assert.equal(wave.jobs[1].diagnostics.container.exitCode, 1);
      assert.doesNotMatch(JSON.stringify(report), /UNGEFILTERTER PROXY/);
      assert.match(wave.jobs[1].reason, /Tests fehlgeschlagen/);
      assert.equal(wave.jobs[1].result, undefined);
      assert.equal(removed.length, 3);
    } else {
      assert.equal(report.status, 'nicht nachgewiesen');
      assert.equal(started, 0);
      assert.equal(made, mode === 'ohne Zustimmung' ? 0 : 1);
      assert.equal(removed.length, mode === 'Factory-Start' ? 1 : 0);
      if (mode === 'Cleanup-Fehler') assert.match(report.reason, /rm fehlgeschlagen/);
    }
  });
});
