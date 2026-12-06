#!/usr/bin/env python3
"""Manueller Mac-Studio-Helfer. Startet/stoppt keinen Dienst; liest keine Zugangsdatei.

Nach konkreter Freigabe führt Thomas selbst aus. --check verändert nichts.
Das Manifest und dieser Helfer müssen vor der Ausführung gegengeprüft sein.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

REPO = Path('/Users/thomasswiderski/software-factory')
CONFIG = REPO / 'config/config.json'
SERVICE = 'system/de.rt-holding.software-factory'
DOCKER = ['/opt/homebrew/bin/docker', '--host', 'unix:///Users/thomasswiderski/.colima/factory/docker.sock']
GIT = ['/usr/bin/git', '-C', str(REPO)]
LOCK = Path('/var/run/factory-pocock-switch.lock')
SHA = re.compile(r'[0-9a-f]{40}\Z')
IMAGE = re.compile(r'sha256:[0-9a-f]{64}\Z')
HASH = re.compile(r'[0-9a-f]{64}\Z')


class Stop(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Stop(message)


def run(args, allowed=(0,)):
    # Fehlerausgaben können Konfigurationswerte enthalten: niemals weiterreichen.
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        raise Stop('Werkzeug nicht erreichbar oder Zeitlimit; keine Wiederholung.') from None
    require(result.returncode in allowed, 'Werkzeugprüfung fehlgeschlagen; Dienst gestoppt lassen.')
    return result


def config_hash(config):
    return hashlib.sha256(json.dumps({k: v for k, v in config.items() if k != 'image'},
                                    sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def manifest_load(path, approval=None):
    require(path.is_file() and not path.is_symlink(), 'Manifest muss normale Datei sein.')
    raw = path.read_bytes()
    if approval is not None:
        require(HASH.fullmatch(approval) and hashlib.sha256(raw).hexdigest() == approval,
                'Manifest stimmt nicht mit der freigegebenen Prüfsumme überein.')
    try:
        m = json.loads(raw)
        require(m['schemaVersion'] == 1, 'Unbekanntes Manifestformat.')
        for k in ('oldCommit', 'newCommit'):
            require(isinstance(m[k], str) and SHA.fullmatch(m[k]), 'Ungültiger Commit im Manifest.')
        for k in ('oldImage', 'newImage'):
            require(isinstance(m[k], str) and IMAGE.fullmatch(m[k]), 'Ungültige Image-ID im Manifest.')
        require(isinstance(m['configWithoutImageSha256'], str) and HASH.fullmatch(m['configWithoutImageSha256']),
                'Ungültige Konfigurationsprüfsumme.')
        require(isinstance(m['requiredImages'], list), 'Image-Nachweise fehlen.')
        for item in m['requiredImages']:
            require(isinstance(item['reference'], str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._:/-]*', item['reference']),
                    'Ungültige Image-Referenz.')
            require(IMAGE.fullmatch(item['id']), 'Ungültiger Image-Nachweis.')
    except (ValueError, KeyError, TypeError):
        raise Stop('Manifest unvollständig oder ungültig.') from None
    return m


def read_config(path):
    require(not path.is_symlink() and path.resolve() == path, 'Konfigurationspfad ist verlinkt.')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as f:
            st = os.fstat(f.fileno())
            require(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600 and st.st_uid == 501,
                    'Konfiguration braucht normale Datei, Eigentümer 501 und Modus 0600.')
            raw = f.read()
        c = json.loads(raw)
        require(isinstance(c, dict), 'Konfiguration ist kein Objekt.')
        return c, raw, st
    except (OSError, ValueError):
        raise Stop('Konfiguration nicht sicher lesbar.') from None


def stopped():
    result = run(['/bin/launchctl', 'print', SERVICE], allowed=(0, 3, 113))
    # Nur eindeutiges Nichtvorhandensein gilt; Rechte- und Syntaxfehler sind kein Stopp.
    require(result.returncode != 0 and 'Could not find service' in result.stderr
            and 'de.rt-holding.software-factory' in result.stderr,
            'Runner-Dienst ist geladen oder sein Stillstand nicht eindeutig belegt.')
    p = run(['/usr/bin/pgrep', '-f', r'bun.*runner/main\.ts'], allowed=(0, 1))
    require(p.returncode == 1 and not p.stdout.strip(), 'Runner-Prozess vorhanden; nicht umstellen.')
    for label in ('software-factory=1', 'sf.improve=1'):
        r = run(DOCKER + ['ps', '-a', '--filter', 'label=' + label, '--format', '{{.ID}}'])
        require(not r.stdout.strip(), 'Job- oder Verbesserungscontainer vorhanden; erst auswerten lassen.')


def preflight(m, rollback=False):
    require(REPO.is_dir() and REPO.resolve() == REPO, 'Falscher oder verlinkter Betriebsordner.')
    stopped()
    hooks = run(GIT + ['config', '--path', '--get', 'core.hooksPath'], allowed=(0, 1))
    hook_dir = Path(hooks.stdout.strip()) if hooks.returncode == 0 else Path(run(GIT + ['rev-parse', '--git-path', 'hooks']).stdout.strip())
    if not hook_dir.is_absolute():
        hook_dir = REPO / hook_dir
    require(not os.access(hook_dir / 'post-checkout', os.X_OK), 'Aktiver Checkout-Hook: Wirkung zuerst prüfen.')
    head = run(GIT + ['rev-parse', 'HEAD']).stdout.strip()
    allowed_heads = (m['oldCommit'], m['newCommit']) if rollback else (m['oldCommit'],)
    require(head in allowed_heads, 'Quellstand weicht vom freigegebenen Ausgang ab.')
    require(not run(GIT + ['status', '--porcelain', '--untracked-files=no']).stdout.strip(),
            'Versionierte Dateien sind verändert.')
    untracked = run(GIT + ['ls-files', '--others', '--exclude-standard', '-z']).stdout.split('\0')
    require(all(not p or p.startswith(('.local/', 'config/', 'data/')) for p in untracked),
            'Unbekannte unversionierte Dateien im Betriebsrepo.')
    for marker in ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'):
        p = Path(run(GIT + ['rev-parse', '--git-path', marker]).stdout.strip())
        if not p.is_absolute():
            p = REPO / p
        require(not p.exists(), 'Git-Operation noch nicht abgeschlossen.')
    target = m['oldCommit'] if rollback else m['newCommit']
    require(run(GIT + ['rev-parse', '--verify', target + '^{commit}']).stdout.strip() == target,
            'Zielcommit liegt lokal nicht vor.')
    # Die erlaubten Betriebsdaten dürfen im Ziel niemals versioniert werden.
    require(not run(GIT + ['ls-tree', '-r', '--name-only', target, '--', '.local', 'config', 'data']).stdout.strip(),
            'Zielcommit würde Betriebsdaten überlagern.')
    # Der Rückweg hängt nur vom alten Image ab, nicht von einem defekten/entfernten Kandidaten.
    images = [{'reference': m['oldImage'], 'id': m['oldImage']}]
    if not rollback:
        images += [{'reference': m['newImage'], 'id': m['newImage']}] + m['requiredImages']
    for item in images:
        got = run(DOCKER + ['image', 'inspect', item['reference'], '--format', '{{.Id}}']).stdout.strip()
        require(got == item['id'], 'Vorbereitetes Image fehlt oder hat eine andere ID.')
    c, raw, st = read_config(CONFIG)
    require(config_hash(c) == m['configWithoutImageSha256'], 'Andere Konfigurationsfelder haben sich verändert.')
    require(c.get('image') in ((m['oldImage'], m['newImage']) if rollback else (m['oldImage'],)),
            'Konfiguriertes Image weicht vom freigegebenen Ausgang ab.')
    return c, raw, st, target


def replace_config(path, original, c, st, image):
    # Zweite Prüfung unmittelbar vor Ersetzen; ohne Sicherungskopie von Geheimwerten.
    _, now, current_st = read_config(path)
    require(now == original and (current_st.st_dev, current_st.st_ino) == (st.st_dev, st.st_ino),
            'Konfiguration wurde parallel verändert; nicht überschreiben.')
    changed = dict(c, image=image)
    fd, temp = tempfile.mkstemp(prefix='.image-switch-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as f:
            os.fchmod(f.fileno(), 0o600)
            if os.geteuid() == 0:
                os.fchown(f.fileno(), st.st_uid, st.st_gid)
            json.dump(changed, f, ensure_ascii=False, indent=2)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        check, _, check_st = read_config(path)
        require(check == changed and check_st.st_gid == st.st_gid, 'Konfigurations-Rücklesen fehlgeschlagen.')
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def perform(m, rollback=False):
    c, raw, st, target = preflight(m, rollback)
    run(GIT + ['checkout', '--detach', target])
    # Kein automatisches Zurückdrehen bei Fehler: --rollback unterstützt Teilzustände.
    require(run(GIT + ['rev-parse', 'HEAD']).stdout.strip() == target, 'Checkout-Rücklesen fehlgeschlagen.')
    stopped()
    replace_config(CONFIG, raw, c, st, m['oldImage'] if rollback else m['newImage'])
    require(not run(GIT + ['status', '--porcelain', '--untracked-files=no']).stdout.strip(),
            'Arbeitsbaum nach Wechsel nicht sauber; Dienst gestoppt lassen.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true')
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--rollback', action='store_true')
    parser.add_argument('--manifest', type=Path, required=True)
    parser.add_argument('--approved-manifest-sha256')
    args = parser.parse_args()
    try:
        require(sys.platform == 'darwin', 'Nur für den Mac Studio vorgesehen.')
        if args.check:
            m = manifest_load(args.manifest)
            preflight(m)
            print('PRÜFUNG OK: Dienst gestoppt, Stände und Images passen. Keine Änderung.')
            return 0
        require(os.geteuid() == 0, 'Umstellen/Rückweg führt Thomas als root aus.')
        require(args.approved_manifest_sha256 is not None, 'Freigegebene Manifest-Prüfsumme fehlt.')
        m = manifest_load(args.manifest, args.approved_manifest_sha256)
        fd = os.open(LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise Stop('Ein Umstellungshelfer läuft bereits.') from None
            perform(m, args.rollback)
        print('WECHSEL GEPRÜFT. Dienst bleibt gestoppt; manueller Start und Wirkungskontrolle stehen aus.')
        return 0
    except (Stop, OSError):
        # Keine Exceptiontexte aus IO-/Subprozessfehlern (mögliche Geheimwerte).
        error = sys.exc_info()[1]
        print('STOPP: ' + (str(error) if isinstance(error, Stop) else 'Dateizugriff fehlgeschlagen.')
              + ' Dienst gestoppt lassen; keine automatische Wiederholung.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
