"""Nur temporäre Dateien und gefälschte Kommandos, keine Betriebszugriffe."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('switch', Path(__file__).with_name('switch.py'))
sw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sw)
OLD = 'a' * 40
NEW = 'b' * 40
OLD_IMAGE = 'sha256:' + 'c' * 64
NEW_IMAGE = 'sha256:' + 'd' * 64


class SwitchTests(unittest.TestCase):
    def test_docker_host_is_fixed_independent_of_root_context(self):
        self.assertEqual(sw.DOCKER, ['/opt/homebrew/bin/docker', '--host',
                                    'unix:///Users/thomasswiderski/.colima/factory/docker.sock'])

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name).resolve()
        self.config = self.repo / 'config/config.json'
        self.config.parent.mkdir()
        self.config.write_text(json.dumps({'image': OLD_IMAGE, 'private': 'synthetisch-nicht-ausgeben', 'maxParallel': 2}))
        self.config.chmod(0o600)
        if os.geteuid() == 0:
            os.chown(self.config, 501, os.getgid())
        self.state = {'head': OLD, 'service': False, 'process': False, 'containers': False, 'dirty': False,
                      'untracked': 'config/config.json\0data/state.json\0', 'images': True, 'newTrackedData': False}
        self.calls = []
        self.m = {'schemaVersion': 1, 'oldCommit': OLD, 'newCommit': NEW, 'oldImage': OLD_IMAGE,
                  'newImage': NEW_IMAGE, 'requiredImages': [{'reference': 'sf-hv:test', 'id': NEW_IMAGE}],
                  'configWithoutImageSha256': sw.config_hash(json.loads(self.config.read_text()))}
        self.patches = [patch.object(sw, 'REPO', self.repo), patch.object(sw, 'CONFIG', self.config),
                        patch.object(sw, 'GIT', ['git', '-C', str(self.repo)]), patch.object(sw, 'run', self.fake)]
        for p in self.patches:
            p.start()
        self.addCleanup(self.tmp.cleanup)
        for p in self.patches:
            self.addCleanup(p.stop)

    def fake(self, args, allowed=(0,)):
        self.calls.append(args)
        out, err, rc = '', '', 0
        if args[0] == '/bin/launchctl':
            if not self.state['service']:
                rc, err = 113, 'Could not find service "de.rt-holding.software-factory" in domain for system'
        elif args[0] == '/usr/bin/pgrep':
            rc, out = (0, '123\n') if self.state['process'] else (1, '')
        elif 'ps' in args:
            out = 'container123\n' if self.state['containers'] else ''
        elif 'inspect' in args:
            ref = args[args.index('inspect') + 1]
            out = (NEW_IMAGE if ref == 'sf-hv:test' else ref) if self.state['images'] else 'sha256:' + 'e' * 64
        elif args[3:5] == ['rev-parse', 'HEAD']:
            out = self.state['head']
        elif 'core.hooksPath' in args:
            rc = 1
        elif '--git-path' in args:
            out = str(self.repo / '.git' / args[-1])
        elif '--verify' in args:
            out = args[-1].split('^')[0]
        elif 'status' in args:
            out = ' M runner/main.ts\n' if self.state['dirty'] else ''
        elif 'ls-files' in args:
            out = self.state['untracked']
        elif 'ls-tree' in args:
            out = 'data/state.json\n' if self.state['newTrackedData'] else ''
        elif 'checkout' in args:
            self.state['head'] = args[-1]
        else:
            raise AssertionError(args)
        return subprocess.CompletedProcess(args, rc, out, err)

    def test_apply_and_rollback_preserve_other_config_and_permissions(self):
        before = json.loads(self.config.read_text())
        sw.perform(self.m)
        after = json.loads(self.config.read_text())
        self.assertEqual(after, dict(before, image=NEW_IMAGE))
        self.assertEqual(self.state['head'], NEW)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.config.stat().st_uid, 501)
        sw.perform(self.m, rollback=True)
        self.assertEqual(json.loads(self.config.read_text()), before)
        self.assertEqual(self.state['head'], OLD)
        self.assertFalse(any('start' in c or 'stop' in c or 'fetch' in c or 'reset' in c for c in self.calls))

    def test_running_service_process_or_pending_container_blocks_before_checkout(self):
        for key in ('service', 'process', 'containers', 'dirty', 'newTrackedData'):
            with self.subTest(key=key):
                self.state[key] = True
                with self.assertRaises(sw.Stop):
                    sw.perform(self.m)
                self.assertEqual(self.state['head'], OLD)
                self.state[key] = False

    def test_permission_error_is_not_service_stopped(self):
        with patch.object(sw, 'run', return_value=subprocess.CompletedProcess([], 113, '', 'Operation not permitted')):
            with self.assertRaises(sw.Stop):
                sw.stopped()

    def test_unknown_untracked_or_image_drift_blocks(self):
        self.state['untracked'] = 'notes.txt\0'
        with self.assertRaises(sw.Stop):
            sw.perform(self.m)
        self.state['untracked'] = ''
        self.state['images'] = False
        with self.assertRaises(sw.Stop):
            sw.perform(self.m)
        self.assertEqual(self.state['head'], OLD)

    def test_config_drift_does_not_get_overwritten(self):
        c = json.loads(self.config.read_text())
        c['maxParallel'] = 3
        self.config.write_text(json.dumps(c))
        with self.assertRaises(sw.Stop):
            sw.perform(self.m)
        self.assertEqual(self.state['head'], OLD)
        self.assertEqual(json.loads(self.config.read_text())['maxParallel'], 3)

    def test_unsafe_config_and_symlink_rejected(self):
        self.config.chmod(0o644)
        with self.assertRaises(sw.Stop):
            sw.read_config(self.config)
        self.config.chmod(0o600)
        other = self.repo / 'link.json'
        other.symlink_to(self.config)
        with self.assertRaises(sw.Stop):
            sw.read_config(other)

    def test_parallel_config_change_after_checkout_is_not_overwritten(self):
        original_replace = sw.replace_config
        def changed(path, raw, c, st, image):
            path.write_text(json.dumps(dict(c, maxParallel=7)))
            original_replace(path, raw, c, st, image)
        with patch.object(sw, 'replace_config', side_effect=changed):
            with self.assertRaises(sw.Stop):
                sw.perform(self.m)
        self.assertEqual(self.state['head'], NEW)
        self.assertEqual(json.loads(self.config.read_text())['maxParallel'], 7)
        self.assertEqual(json.loads(self.config.read_text())['image'], OLD_IMAGE)

    def test_rollback_recovers_interrupted_checkout_without_resetting_state(self):
        self.state['head'] = NEW
        data = self.repo / 'data/state.json'
        data.parent.mkdir()
        data.write_text('{"newResults":true}')
        sw.perform(self.m, rollback=True)
        self.assertEqual(self.state['head'], OLD)
        self.assertEqual(data.read_text(), '{"newResults":true}')
        inspected = [c[c.index('inspect') + 1] for c in self.calls if 'inspect' in c]
        self.assertEqual(inspected, [OLD_IMAGE])

    def test_manifest_requires_exact_approved_bytes(self):
        path = self.repo / 'manifest.json'
        path.write_text(json.dumps(self.m))
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertEqual(sw.manifest_load(path, digest), self.m)
        path.write_text(path.read_text() + '\n')
        with self.assertRaises(sw.Stop):
            sw.manifest_load(path, digest)

    def test_git_operation_marker_blocks(self):
        marker = self.repo / '.git/rebase-merge'
        marker.mkdir(parents=True)
        with self.assertRaises(sw.Stop):
            sw.perform(self.m)
        self.assertEqual(self.state['head'], OLD)

    def test_executable_checkout_hook_blocks(self):
        hook = self.repo / '.git/hooks/post-checkout'
        hook.parent.mkdir(parents=True)
        hook.write_text('#!/bin/sh\nexit 0\n')
        hook.chmod(0o700)
        with self.assertRaises(sw.Stop):
            sw.perform(self.m)
        self.assertEqual(self.state['head'], OLD)


if __name__ == '__main__':
    unittest.main()
