#!/usr/bin/env python3
"""Opt-in PICKET volume preflight. Never changes host disks or Docker settings."""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys


class CheckError(Exception):
    pass


def command(*args):
    try:
        result = subprocess.run(args, text=True, capture_output=True, timeout=30, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise CheckError(f"cannot execute {args[0]}; install the required host tools") from exc
    if result.returncode:
        # Compose output/errors may contain interpolated credentials. Never print them.
        raise CheckError(f"{args[0]} inspection failed")
    return result.stdout.strip()


def data(*args):
    try:
        return json.loads(command(*args))
    except ValueError as exc:
        raise CheckError(f"invalid JSON from {args[0]}") from exc


def absolute(path):
    return os.path.normpath(os.path.abspath(path))


def within(path, parent):
    return path == parent or path.startswith(parent.rstrip('/') + '/')


def flatten(rows):
    for row in rows:
        yield row
        yield from flatten(row.get('children', []))


def encrypted_block(row):
    # With inverse lsblk, children are backing devices. EVERY route to storage
    # must pass a crypt target; one encrypted RAID leg is insufficient.
    if row.get('type') == 'crypt':
        return True
    children = row.get('children', [])
    return bool(children) and all(encrypted_block(child) for child in children)


class StorageCheck:
    def __init__(self):
        self.mounts = list(flatten(data('findmnt', '--json', '--list', '--output', 'TARGET,SOURCE,FSTYPE,OPTIONS')['filesystems']))
        self.verified = set()

    def check(self, path, label):
        path = absolute(path)
        candidates = [m for m in self.mounts if within(path, m['target'])]
        if not candidates:
            raise CheckError(f"no host mount found for {label}: {path}")
        # Match the entire mount table, not a fallback to an accessible ancestor
        # of Docker's root-only directories. Nested bind mounts must be checked.
        mount = max(candidates, key=lambda m: len(m['target']))
        if sum(m['target'] == mount['target'] for m in candidates) != 1:
            raise CheckError(f"ambiguous overmounted host path for {label}: {path}")
        key = (mount['target'], mount['source'], mount['fstype'])
        if key not in self.verified:
            fs = mount['fstype']
            if fs == 'ecryptfs':
                options = mount.get('options')
                if not isinstance(options, str):
                    raise CheckError(f"cannot verify eCryptfs options for {label}: {path}")
                for option in options.split(','):
                    name, _, value = option.partition('=')
                    if name == 'ecryptfs_passthrough' and value.lower() not in ('n', 'no', '0', 'false'):
                        raise CheckError(f"eCryptfs plaintext passthrough must be disabled for {label}: {path}")
            else:
                # Other filesystems/encryption schemes need their own verifier;
                # a mapper name or a configuration flag is never proof.
                if fs not in ('ext2', 'ext3', 'ext4', 'xfs'):
                    raise CheckError(f"unverified encryption for {label}: {path} (filesystem {fs})")
                source = mount['source'].split('[', 1)[0]
                if not source.startswith('/dev/'):
                    raise CheckError(f"unverified backing device for {label}: {path}")
                rows = data('lsblk', '--json', '--inverse', '--paths', '--output', 'NAME,TYPE', '--', source)['blockdevices']
                if not rows or not all(encrypted_block(row) for row in rows):
                    raise CheckError(f"encryption not proven for {label}: {path} (mount {mount['target']})")
            self.verified.add(key)
        print(f"storage verified: {label}: {path} ({mount['fstype']})")


def protect_secrets(directory):
    secrets = directory / 'secrets'
    if secrets.is_symlink() or not secrets.is_dir():
        raise CheckError('secrets must be an existing real directory; run init-secrets.sh first')
    secrets.chmod(0o700)
    if stat.S_IMODE(secrets.stat().st_mode) != 0o700:
        raise CheckError('cannot secure secrets directory (expected 700)')
    # Keep runtime file modes: Docker services have different UIDs.
    for path in secrets.iterdir():
        if path.is_symlink():
            raise CheckError('symlinks are not allowed inside secrets')
    identity = secrets / 'backup_identity'
    if identity.exists():
        if not identity.is_file():
            raise CheckError('backup_identity must be a regular file')
        if stat.S_IMODE(identity.stat().st_mode) != 0o600:
            identity.chmod(0o600)
        print('ACTION: move the private backup identity to your vault, then remove its host copy')
    print('secrets directory secured: 700; existing runtime secret files preserved')


def require_local_docker():
    contexts = data('docker', 'context', 'inspect')
    endpoint = contexts[0]['Endpoints']['docker']['Host']
    if not os.environ.get('DOCKER_CONTEXT'):
        endpoint = os.environ.get('DOCKER_HOST') or endpoint
    if not endpoint.startswith('unix://'):
        raise CheckError('run security-check.py on the native Linux Docker host, using its local Unix socket')


def verify(directory):
    protect_secrets(directory)
    policy = directory / 'secrets' / 'require_encrypted_volumes'
    if '--require' not in sys.argv and not policy.exists():
        print('PICKET volume encryption enforcement is not enabled; no host storage inspected')
        return
    require_local_docker()
    raw_root = command('docker', 'info', '--format', '{{.DockerRootDir}}')
    if not raw_root.startswith('/'):
        raise CheckError('Docker data root must be an absolute host path')
    lexical_root = absolute(raw_root)
    root = os.path.realpath(lexical_root, strict=True)
    config = data('docker', 'compose', '--profile', '*', 'config', '--format', 'json')
    check = StorageCheck()

    project = config['name']
    configured = config.get('volumes', {})
    names = {v['name'] for v in configured.values()}
    # Include retained and orphaned volumes, not only the current Compose names.
    names.update(command('docker', 'volume', 'ls', '--filter', f'label=com.docker.compose.project={project}', '--format', '{{.Name}}').splitlines())
    all_names = set(command('docker', 'volume', 'ls', '--format', '{{.Name}}').splitlines())
    names.update(n for n in all_names if n.startswith(project + '_'))
    for name in sorted(names):
        definition = next((v for v in configured.values() if v['name'] == name), {})
        if name in all_names:
            volume = data('docker', 'volume', 'inspect', name)[0]
            driver, options = volume['Driver'], volume.get('Options') or {}
            mountpoint = volume['Mountpoint']
        else:
            if definition.get('external'):
                raise CheckError(f"external volume missing: {name}")
            driver, options = definition.get('driver', 'local'), definition.get('driver_opts') or {}
            mountpoint = os.path.join(root, 'volumes', name, '_data')
        if driver != 'local':
            raise CheckError(f"unverified volume driver for {name}: {driver}")
        # Canonical Docker root is readable without descending into private data.
        # Normal local volume paths below it are created/returned by the daemon.
        if within(mountpoint, lexical_root):
            mountpoint = root + mountpoint[len(lexical_root):]
        else:
            mountpoint = os.path.realpath(mountpoint, strict=True)
        if options:
            flags = set(options.get('o', '').split(','))
            if options.get('type') not in ('none', '') or not flags.intersection({'bind', 'rbind'}):
                raise CheckError(f"unverified local volume options: {name}")
            check.check(os.path.realpath(options['device'], strict=True), f'bind source for {name}')
        else:
            check.check(mountpoint, f'volume {name}')
    print(f"PICKET volume security preflight passed: {len(names)} existing/configured volumes checked; no volume changed")


if __name__ == '__main__':
    try:
        directory = Path(__file__).resolve().parent
        os.chdir(directory)
        verify(directory)
    except (CheckError, OSError, KeyError, TypeError, IndexError) as error:
        # Never log subprocess stderr, Compose JSON, secrets or mount options.
        message = str(error) if isinstance(error, CheckError) else 'host inspection incomplete; check host tools, paths and permissions'
        print(f"SECURITY PREFLIGHT BLOCKED: {message}", file=sys.stderr)
        print('Existing services remain running. This check never encrypts, moves or replaces existing volumes.', file=sys.stderr)
        sys.exit(1)
