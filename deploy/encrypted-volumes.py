#!/usr/bin/env python3
"""Explicit PICKET-only volume migration into a LUKS regular file, never a disk.

No action runs from normal rollout/self-hosting. init/migrate/finalize require
root and explicit invocation. Old volumes survive until explicit finalize.
"""
import argparse
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid

DEPLOY = Path(__file__).resolve().parent
GIB = 1024 ** 3


class VolumeError(Exception):
    pass


def run(*args, timeout=300, allow_failure=False):
    try:
        result = subprocess.run(args, text=True, capture_output=True, timeout=timeout,
                                env={**os.environ, 'LC_ALL': 'C'})
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise VolumeError(f'{args[0]} unavailable or timed out') from exc
    if result.returncode and not allow_failure:
        # Never print config, SQL rows, filenames inside data, or key material.
        operation = ' '.join(args[:3] if args[0] == 'docker' else args[:1])
        raise VolumeError(f'{operation} operation failed (exit {result.returncode})')
    return result


def output(*args, **kwargs):
    return run(*args, **kwargs).stdout.strip()


def json_output(*args):
    return json.loads(output(*args))


def atomic(path, content, mode=0o600):
    if path.is_symlink():
        raise VolumeError(f'refusing symlink: {path.name}')
    temporary = path.with_name(path.name + '.pending-' + uuid.uuid4().hex)
    previous = path.stat() if path.exists() else None
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode)
    try:
        if previous is not None:
            os.fchown(fd, previous.st_uid, previous.st_gid)
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'w') as stream:
            stream.write(content); stream.flush(); os.fsync(stream.fileno())
        temporary.replace(path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(directory)
        finally: os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


def compose(*args):
    return output('docker', 'compose', *args)


def project_config(base_only=False):
    contexts = json_output('docker', 'context', 'inspect')
    endpoint = contexts[0]['Endpoints']['docker']['Host']
    if not os.environ.get('DOCKER_CONTEXT'):
        endpoint = os.environ.get('DOCKER_HOST') or endpoint
    if not endpoint.startswith('unix://'):
        raise VolumeError('volume migration requires the native Linux Docker host and its local Unix socket')
    files = ('--file', 'compose.yml') if base_only else ()
    config = json.loads(compose(*files, '--profile', '*', 'config', '--format', 'json'))
    project = config['name']
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,40}', project):
        raise VolumeError('unsupported Compose project name')
    return project, config


def paths(project):
    private = Path('/etc/picket') / project
    return private, private / 'volumes.json'


def save(state):
    atomic(paths(state['project'])[1], json.dumps(state, indent=2) + '\n')


def load(project):
    return json.loads(paths(project)[1].read_text())


def assert_regular(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise VolumeError('encrypted storage/key must be a regular file, never a device or symlink')
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
        raise VolumeError(f'{path.name}: expected root uid=0 and mode 600; '
                          f'found uid={info.st_uid}, mode={stat.S_IMODE(info.st_mode):o}')


def mapping(state):
    return Path('/dev/mapper') / state['mapper']


def owned_mapping(state):
    status = output('cryptsetup', 'status', state['mapper'])
    found = re.search(r'^\s*device:\s*(\S+)\s*$', status, re.M)
    if not found or not Path(found[1]).name.startswith('loop'):
        raise VolumeError('refusing mapper not backed by a loop file')
    loops = output('losetup', '--associated', state['file'], '--noheadings', '--output', 'NAME').splitlines()
    if os.path.realpath(found[1]) not in [os.path.realpath(row.strip()) for row in loops]:
        raise VolumeError('refusing mapper backed by a different file')


def mount_directory(state):
    parent = Path('/run/picket-volumes')
    if parent.is_symlink(): raise VolumeError('PICKET mount parent must not be a symlink')
    parent.mkdir(mode=0o711, exist_ok=True)
    if parent.stat().st_uid != 0: raise VolumeError('PICKET mount parent must be root-owned')
    parent.chmod(0o711)
    target = parent / state['project']
    if str(target) != state['mount'] or target.is_symlink():
        raise VolumeError('invalid per-project volume mountpoint')
    target.mkdir(mode=0o700, exist_ok=True)
    return target


def unlock(state):
    assert_regular(Path(state['file'])); assert_regular(Path(state['key']))
    if run('cryptsetup', 'isLuks', state['file'], allow_failure=True).returncode:
        raise VolumeError('storage is not an existing LUKS file; unlock never formats it')
    if not mapping(state).exists():
        run('cryptsetup', 'open', '--key-file', state['key'], state['file'], state['mapper'])
    owned_mapping(state)
    target = mount_directory(state)
    if os.path.ismount(target):
        source = output('findmnt', '--noheadings', '--mountpoint', str(target), '--output', 'SOURCE')
        if os.path.realpath(source) != os.path.realpath(mapping(state)):
            raise VolumeError('mountpoint belongs to another filesystem')
    else:
        # Docker's local driver may mkdir missing bind sources during boot. A
        # guard checks a separate regular-file witness before starting there.
        # Remove ONLY empty, known directories; never delete a file or data.
        children = list(target.iterdir())
        allowed = {row['logical'] for row in state['sources']} | {'.picket-ready'}
        if any(child.name not in allowed or child.is_symlink() or not child.is_dir() or any(child.iterdir()) for child in children):
            raise VolumeError('refusing nonempty, unmounted destination')
        for child in children: child.rmdir()
        run('mount', '-o', 'nodev,nosuid', str(mapping(state)), str(target))
    os.chown(target, 0, state['deployment_gid']); target.chmod(0o710)
    marker = target / '.picket-volume-storage'
    if not marker.is_file() or marker.read_text().strip() != state['storage_id']:
        raise VolumeError('encrypted filesystem identity does not match; no data copied')
    witness = target / '.picket-ready' / 'storage-id'
    if not witness.is_file() or witness.read_text().strip() != state['storage_id']:
        raise VolumeError('encrypted runtime witness is missing or invalid; applications left stopped')


def inspect_sources(config):
    existing = set(output('docker', 'volume', 'ls', '--format', '{{.Name}}').splitlines())
    result = []
    for logical, definition in config.get('volumes', {}).items():
        if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', logical):
            raise VolumeError('unsupported logical volume name')
        name = definition['name']
        row = {'logical': logical, 'old': name, 'source': None}
        if name in existing:
            volume = json_output('docker', 'volume', 'inspect', name)[0]
            if volume['Driver'] != 'local' or volume.get('Options'):
                raise VolumeError(f'migration supports ordinary local source volumes only: {name}')
            row['source'] = volume['Mountpoint']
        elif definition.get('external'):
            raise VolumeError(f'external source volume missing: {name}')
        result.append(row)
    return result


def build_guard():
    source = DEPLOY / 'volume-guard'
    digest = hashlib.sha256((source / 'main.go').read_bytes() + (source / 'Dockerfile').read_bytes()).hexdigest()[:20]
    tag = f'picket-volume-guard:{digest}'
    run('docker', 'build', '--tag', tag, str(DEPLOY / 'volume-guard'), timeout=600)
    cid = output('docker', 'create', tag)
    try:
        with tempfile.TemporaryDirectory(prefix='picket-guard-build-') as temporary:
            path = Path(temporary) / 'volume-guard'
            run('docker', 'cp', f'{cid}:/volume-guard', str(path))
            return path.read_bytes()
    finally:
        run('docker', 'rm', cid, allow_failure=True)


def target_volumes(state, create=False, allow_missing=False):
    if not state['sources']: return
    existing = set(output('docker', 'volume', 'ls', '--format', '{{.Name}}').splitlines())
    for row in state['sources']:
        name = f'{state["project"]}_enc_{row["logical"].replace("-", "_")}'
        options = {'type':'none', 'o':'bind', 'device':str(Path(state['mount']) / row['logical'])}
        if name not in existing:
            if create:
                output('docker', 'volume', 'create', '--driver', 'local',
                       '--label', f'com.docker.compose.project={state["project"]}',
                       '--label', f'com.docker.compose.volume={row["logical"]}',
                       '--opt', 'type=none', '--opt', 'o=bind', '--opt', f'device={options["device"]}', name)
            elif allow_missing:
                continue
            else:
                raise VolumeError(f'encrypted target volume missing: {name}')
        volume = json_output('docker', 'volume', 'inspect', name)[0]
        if volume['Driver'] != 'local' or volume.get('Options') != options:
            raise VolumeError(f'encrypted target volume has unexpected driver/options: {name}; no source removed')


def guarded_services(state, config):
    def arguments(value):
        if value is None: return []
        return shlex.split(value) if isinstance(value, str) else value
    result = {}
    for name, service in config['services'].items():
        image = json_output('docker', 'image', 'inspect', service['image'])[0]['Config']
        explicit = service.get('entrypoint') is not None
        entrypoint = arguments(service.get('entrypoint') if explicit else image.get('Entrypoint'))
        # Compose ignores image CMD when its entrypoint is explicitly replaced.
        command = arguments(service.get('command') if service.get('command') is not None
                            else ([] if explicit else image.get('Cmd')))
        if not entrypoint and not command:
            raise VolumeError(f'service has no executable startup command: {name}')
        result[name] = {
            'entrypoint':['/picket-volume-guard', *entrypoint], 'command':command,
            'environment':{'PICKET_VOLUME_STORAGE_ID':state['storage_id']},
            'volumes':[
                {'type':'bind','source':str(paths(state['project'])[0] / 'volume-guard'),
                 'target':'/picket-volume-guard','read_only':True,'bind':{'create_host_path':False}},
                {'type':'bind','source':str(Path(state['mount']) / '.picket-ready'),
                 'target':'/run/picket-encrypted-storage-ready','read_only':True,'bind':{'create_host_path':False}},
            ],
        }
    return result


def refresh_guards():
    """Refresh only owned Compose metadata; never read root keys or touch data."""
    project, base = project_config(base_only=True)
    path = DEPLOY / 'compose.encrypted.yml'
    override = json.loads(path.read_text())
    if set(override['volumes']) != set(base.get('volumes', {})):
        raise VolumeError('volume set changed; review encrypted storage provisioning before rollout')
    identities = {service['environment']['PICKET_VOLUME_STORAGE_ID'] for service in override['services'].values()}
    if len(identities) != 1: raise VolumeError('inconsistent encrypted storage identity')
    identity = identities.pop()
    if not re.fullmatch(r'[a-f0-9]{32}', identity): raise VolumeError('invalid storage identity')
    mount = f'/run/picket-volumes/{project}'
    for logical, volume in override['volumes'].items():
        if volume.get('driver_opts', {}).get('device') != f'{mount}/{logical}':
            raise VolumeError('encrypted volume paths changed; refusing metadata refresh')
    # App images were just pulled by rollout. New infrastructure images may be
    # missing locally after an explicit Compose update; fetch only those missing.
    for image in {service['image'] for service in base['services'].values()}:
        if run('docker', 'image', 'inspect', image, allow_failure=True).returncode:
            run('docker', 'pull', image, timeout=600)
    override['services'] = guarded_services({'project':project,'storage_id':identity,'mount':mount}, base)
    atomic(path, json.dumps(override, indent=2) + '\n', stat.S_IMODE(path.stat().st_mode))
    print('Encrypted storage guards refreshed from current base commands and image defaults; volumes unchanged.')


def initialize(project, config, requested_size):
    private, state_path = paths(project)
    if state_path.exists():
        raise VolumeError('storage already initialized; use unlock/status, never reformat')
    for binary in ['cryptsetup', 'mkfs.ext4', 'rsync', 'losetup', 'mount', 'findmnt', 'systemctl']:
        if not shutil.which(binary):
            raise VolumeError(f'optional volume encryption requires host tool: {binary}')
    if (DEPLOY / 'compose.encrypted.yml').exists():
        raise VolumeError('existing encrypted Compose file requires inspection; refusing overwrite')
    sources = inspect_sources(config)
    used = sum(int(output('du', '-skx', row['source']).split()[0]) * 1024 for row in sources if row['source'])
    size = requested_size or max(16, math.ceil((used * 2 + 8 * GIB) / GIB))
    if size * GIB < used + max(64 * 1024 ** 2, math.ceil(used * 0.2)):
        raise VolumeError('requested file too small for existing data plus safety margin')
    storage = DEPLOY.parent / 'encrypted-volumes'
    if storage.is_symlink(): raise VolumeError('storage directory must not be a symlink')
    storage.mkdir(mode=0o700, exist_ok=True); storage.chmod(0o700)
    if shutil.disk_usage(storage).free < size * GIB + 2 * GIB:
        raise VolumeError('not enough free space; no disk or volume changed')
    if private.is_symlink(): raise VolumeError('private key directory must not be a symlink')
    private.mkdir(mode=0o700, parents=True, exist_ok=True); private.chmod(0o700)
    filename = storage / f'{project}.luks'
    if filename.exists() or filename.is_symlink():
        raise VolumeError('existing storage file requires inspection; refusing overwrite')
    key = private / 'volume.key'
    if key.exists(): raise VolumeError('existing key requires inspection; refusing overwrite')
    guard = build_guard()
    fd = os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(os.urandom(64)); stream.flush(); os.fsync(stream.fileno())
    # O_EXCL/O_NOFOLLOW plus regular-file checks exclude EVERY physical device.
    fd = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try: os.posix_fallocate(fd, 0, size * GIB); os.fsync(fd)
    finally: os.close(fd)
    assert_regular(filename)
    guard_path = private / 'volume-guard'
    fd = os.open(guard_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o755)
    with os.fdopen(fd, 'wb') as stream:
        os.fchmod(stream.fileno(), 0o755)
        stream.write(guard); stream.flush(); os.fsync(stream.fileno())
    state = {'project': project, 'file': str(filename), 'key': str(key), 'size_gib': size,
             'mapper': f'picket-volumes-{project}', 'mount': f'/run/picket-volumes/{project}',
             'storage_id': uuid.uuid4().hex, 'phase': 'initializing', 'sources': sources,
             'deployment_uid': (DEPLOY / '.rollout.lock').stat().st_uid,
             'deployment_gid': (DEPLOY / '.rollout.lock').stat().st_gid}
    save(state)
    run('cryptsetup', 'luksFormat', '--type', 'luks2', '--batch-mode', '--pbkdf', 'argon2id',
        '--pbkdf-memory', '65536', '--pbkdf-parallel', '1', '--key-file', str(key), str(filename))
    run('cryptsetup', 'open', '--key-file', str(key), str(filename), state['mapper'])
    owned_mapping(state)
    # This mapper has just been created from our NEW regular file, checked above.
    run('mkfs.ext4', '-q', '-m', '0', str(mapping(state)))
    target = mount_directory(state)
    if os.path.ismount(target) or any(target.iterdir()):
        raise VolumeError('refusing occupied encrypted mountpoint')
    run('mount', '-o', 'nodev,nosuid', str(mapping(state)), str(target))
    os.chown(target, 0, state['deployment_gid']); target.chmod(0o710)
    atomic(target / '.picket-volume-storage', state['storage_id'] + '\n', 0o444)
    ready = target / '.picket-ready'; ready.mkdir(mode=0o755)
    atomic(ready / 'storage-id', state['storage_id'] + '\n', 0o444)
    ready.chmod(0o555)
    run('cryptsetup', 'luksHeaderBackup', str(filename), '--header-backup-file', str(private / 'luks-header.backup'))
    (private / 'luks-header.backup').chmod(0o600)
    state['phase'] = 'prepared'; save(state)
    print(f'Prepared {size} GiB regular-file storage for {len(sources)} PICKET volumes. No source volume changed.')
    print(f'Back up {key} and {private / "luks-header.backup"} to your private vault; never send their contents.')


def fingerprint():
    # Only hashes and counts leave SQL. App writers are stopped before capture.
    tables = ['stats_voice_segments', 'stats_voice_events', 'stats_users', 'stats_channels',
              'stats_voice_presence', 'stats_privacy', 'stats_settings', 'guild_settings', 'schema_migrations']
    queries = [f"SELECT '{table}',count(*),md5(COALESCE(string_agg(to_jsonb(t)::text,'' ORDER BY to_jsonb(t)::text),'')) FROM {table} t;" for table in tables]
    return compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'picket', '-At',
                   '-v', 'ON_ERROR_STOP=1', '-c', '\n'.join(queries))


def wait_postgres():
    for _ in range(60):
        result = run('docker', 'compose', 'exec', '-T', 'postgres', 'pg_isready', '-U', 'postgres', '-d', 'picket', allow_failure=True)
        if result.returncode == 0: return
        time.sleep(1)
    raise VolumeError('PostgreSQL readiness timeout; existing source volumes preserved')


def install_service(state):
    # A separate service starts ONLY this project's existing containers after
    # unlocking. No Docker daemon configuration/dependency is modified.
    if not re.fullmatch(r'/[A-Za-z0-9_./-]+', str(DEPLOY)):
        raise VolumeError('systemd installation requires a deployment path without whitespace')
    name = f'picket-volumes-{state["project"]}.service'
    unit = Path('/etc/systemd/system') / name
    if unit.exists() and not unit.read_text().startswith('# Managed by PICKET volume encryption\n'):
        raise VolumeError('refusing unrelated existing systemd unit')
    content = f'''# Managed by PICKET volume encryption
[Unit]
Description=Encrypted Docker volumes for PICKET project {state['project']}
Requires=docker.service
After=docker.service
PartOf=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory={DEPLOY}
ExecStart=/usr/bin/python3 {DEPLOY}/encrypted-volumes.py unlock
ExecStartPost=/usr/bin/python3 {DEPLOY}/encrypted-volumes.py resume
ExecStop=/usr/bin/python3 {DEPLOY}/encrypted-volumes.py close
TimeoutStartSec=300
TimeoutStopSec=300
[Install]
WantedBy=multi-user.target
'''
    atomic(unit, content, 0o644)
    run('systemctl', 'daemon-reload'); run('systemctl', 'enable', name)


def migrate(state):
    if state['phase'] != 'prepared':
        raise VolumeError('migrate requires prepared, unused storage; never recopy over an active target')
    unlock(state)
    _, current = project_config()
    if {r['logical']: r['old'] for r in state['sources']} != {k: v['name'] for k, v in current.get('volumes', {}).items()}:
        raise VolumeError('source volume configuration changed since init; refusing a stale source map')
    target_volumes(state, allow_missing=True)
    # Refuse shared volumes: other projects must not be stopped or copied live.
    for row in state['sources']:
        for cid in output('docker', 'ps', '-aq', '--filter', f'volume={row["old"]}').splitlines():
            owner = output('docker', 'inspect', '--format', '{{index .Config.Labels "com.docker.compose.project"}}', cid)
            if owner != state['project']:
                raise VolumeError(f'source volume shared with another project: {row["old"]}')
    ids = compose('ps', '-q', 'picket').splitlines()
    if len(ids) != 1: raise VolumeError('expected one stable bot replica before volume migration')
    image = output('docker', 'inspect', '--format', '{{.Config.Image}}', ids[0])
    if not re.fullmatch(r'ghcr\.io/[a-z0-9._/-]+@sha256:[a-f0-9]{64}', image):
        raise VolumeError('expected a pinned running application image; refusing an application upgrade')
    os.environ['PICKET_IMAGE'] = image
    # Root runs this maintenance command; backups must keep the deployment
    # account's UID/GID rather than reverting to Compose's generic defaults.
    os.environ['PICKET_BACKUP_UID'] = str(state['deployment_uid'])
    os.environ['PICKET_BACKUP_GID'] = str(state['deployment_gid'])
    # Resolve image defaults using the actual running application digest.
    _, current = project_config()
    services = guarded_services(state, current)
    pg_ids = compose('ps', '-q', 'postgres').splitlines()
    if len(pg_ids) != 1: raise VolumeError('expected one running source PostgreSQL container')
    pg_image = output('docker', 'inspect', '--format', '{{.Image}}', pg_ids[0])
    if output('docker', 'image', 'inspect', '--format', '{{.Id}}', current['services']['postgres']['image']) != pg_image:
        raise VolumeError('PostgreSQL image differs from the running source; pin it before volume migration')
    state['running'] = sorted(set(compose('--profile', '*', 'ps', '--services', '--status', 'running').splitlines()))
    if 'postgres' not in state['running']: raise VolumeError('source PostgreSQL must be running')
    dotenv = DEPLOY / '.env'
    original = dotenv.read_text(); mode = stat.S_IMODE(dotenv.stat().st_mode)
    if re.search(r'^COMPOSE_FILE=', original, re.M):
        raise VolumeError('custom COMPOSE_FILE requires an explicit reviewed merge')
    atomic(paths(state['project'])[0] / 'dotenv.before-migration', original)
    state['dotenv_mode'] = mode; state['image'] = image; save(state)
    os.environ['BACKUP_SOURCE_IMAGE'] = image
    run('sh', str(DEPLOY / 'backup.sh'), 'pre-migration', timeout=3600)
    os.environ.pop('BACKUP_SOURCE_IMAGE', None)
    print('Pre-migration encrypted backup verified; original Stats remain in the full volume copy.', flush=True)
    writers_started = False
    try:
        # Snapshot counters only after all application writers/jobs have stopped.
        print('Stopping PICKET writers and recording SQL fingerprints.', flush=True)
        if len(state['running']) > 1:
            compose('stop', *[s for s in state['running'] if s != 'postgres'])
        state['fingerprint'] = fingerprint(); save(state)
        compose('stop', 'postgres')
        for row in state['sources']:
            print(f'Copying and verifying PICKET volume: {row["logical"]}', flush=True)
            target = Path(state['mount']) / row['logical']; target.mkdir(mode=0o700)
            if row['source']:
                run('rsync', '-aHAX', '--numeric-ids', '--', row['source'] + '/', str(target) + '/', timeout=3600)
                check = output('rsync', '-aHAXnc', '--numeric-ids', '--delete', '--itemize-changes', '--', row['source'] + '/', str(target) + '/', timeout=3600)
                if check: raise VolumeError(f'copy verification failed for {row["logical"]}; source retained')
            row['new'] = f'{state["project"]}_enc_{row["logical"].replace("-", "_")}'
        # Compose may reuse an existing ordinary volume despite different
        # driver_opts. Create and inspect every target before starting services.
        target_volumes(state, create=True)
        override = {'volumes': {row['logical']: {'name': row['new'], 'driver': 'local',
                    'driver_opts': {'type': 'none', 'o': 'bind', 'device': str(Path(state['mount']) / row['logical'])}}
                    for row in state['sources']}}
        override['services'] = services
        override_path = DEPLOY / 'compose.encrypted.yml'
        atomic(override_path, json.dumps(override, indent=2) + '\n')
        os.chown(override_path, state['deployment_uid'], state['deployment_gid'])
        atomic(dotenv, original.rstrip('\n') + '\nCOMPOSE_FILE=compose.yml:compose.encrypted.yml\n', mode)
        atomic(DEPLOY / 'secrets' / 'encrypted_volumes_active', '', 0o644)
        print('Starting only PostgreSQL and checking exact SQL fingerprints before writers.', flush=True)
        compose('up', '-d', '--no-deps', '--wait', 'postgres'); wait_postgres()
        if fingerprint() != state['fingerprint']:
            raise VolumeError('SQL facts/configuration differ; application writers have not restarted')
        state['phase'] = 'writers_starting'; save(state)
        install_service(state)
        writers_started = True
        others = [s for s in state['running'] if s != 'postgres']
        if others: compose('up', '-d', '--no-deps', '--wait', *others)
        state['phase'] = 'migrated'; save(state)
        print('Volume copies and SQL hashes/counts verified. PICKET restarted on encrypted volumes using the same image.')
        print('Check actual Stats and monitoring, then run finalize to retire plaintext source volumes and enforce future rollouts.')
    except BaseException as original_error:
        if writers_started:
            state['phase'] = 'needs_attention'; save(state)
            print('Encrypted target may contain new writes: preserving it and its configuration. Do not recopy or roll back to stale sources.', file=sys.stderr)
        else:
            # Safe only before any writer has started against the encrypted copy.
            try:
                run('docker', 'compose', '--profile', '*', 'stop', allow_failure=True)
                atomic(dotenv, original, mode)
                (DEPLOY / 'secrets' / 'encrypted_volumes_active').unlink(missing_ok=True)
                compose('up', '-d', '--wait', *state['running'])
                print('Original configuration and source services restored; no source volume removed.', file=sys.stderr)
            except Exception:
                print('Automatic source restart failed; source volumes are retained for recovery.', file=sys.stderr)
            state['phase'] = 'copy_failed'; save(state)
        raise original_error


def resume(state):
    unlock(state)
    if state['phase'] not in ('migrated', 'finalized', 'needs_attention', 'writers_starting'):
        raise VolumeError('volume migration is not complete; refusing automatic start')
    os.environ['PICKET_IMAGE'] = state['image']
    os.environ['PICKET_BACKUP_UID'] = str(state['deployment_uid'])
    os.environ['PICKET_BACKUP_GID'] = str(state['deployment_gid'])
    compose('start', 'postgres'); wait_postgres()
    others = [s for s in state['running'] if s != 'postgres']
    if others: compose('start', *others)


def recover(state, image):
    """Reconstruct containers from an existing, complete encrypted storage copy."""
    if state['phase'] != 'finalized':
        raise VolumeError('recover requires a finalized full-storage copy, never an empty init')
    if output('docker', 'ps', '-q', '--filter', f'label=com.docker.compose.project={state["project"]}'):
        raise VolumeError('recovery refused while PICKET containers are running')
    owner = DEPLOY.stat()
    if (owner.st_uid, owner.st_gid) != (state['deployment_uid'], state['deployment_gid']):
        raise VolumeError('restore the original deployment UID/GID before recovery')
    unlock(state)
    for row in state['sources']:
        directory = Path(state['mount']) / row['logical']
        if directory.is_symlink() or not directory.is_dir() or directory.stat().st_dev != Path(state['mount']).stat().st_dev:
            raise VolumeError('full storage recovery requires every original data directory')
    version = Path(state['mount']) / 'pgdata' / '19' / 'docker' / 'PG_VERSION'
    if not version.is_file() or version.read_text().strip() != '19':
        raise VolumeError('full storage recovery requires the existing PostgreSQL 19 cluster; refusing an empty replacement')
    os.environ['PICKET_IMAGE'] = image
    os.environ['PICKET_BACKUP_UID'] = str(state['deployment_uid'])
    os.environ['PICKET_BACKUP_GID'] = str(state['deployment_gid'])
    os.environ['COMPOSE_FILE'] = 'compose.yml:compose.encrypted.yml'
    _, config = project_config()
    runtime = [name for name in compose('config', '--services').splitlines()
               if config['services'][name].get('restart') == 'unless-stopped']
    if not {'postgres', 'picket', 'picket-stats'}.issubset(runtime):
        raise VolumeError('recovery requires the normal PICKET runtime services')
    target_volumes(state, create=True)
    run('docker', 'compose', 'build', 'backup', timeout=600)
    refresh_guards()
    run(sys.executable, str(DEPLOY / 'security-check.py'), '--require')
    state['image'] = image; state['running'] = sorted(runtime); save(state)
    try:
        compose('up', '-d', '--no-deps', '--wait', 'postgres'); wait_postgres()
        install_service(state)
        compose('up', '-d', '--no-deps', '--wait', *[s for s in runtime if s != 'postgres'])
    except BaseException:
        state['phase'] = 'needs_attention'; save(state)
        raise
    atomic(DEPLOY / 'secrets' / 'require_encrypted_volumes', '', 0o644)
    print('Existing encrypted storage recovered; runtime containers recreated without SQL restore or schema migration.')


def finalize(state):
    if state['phase'] not in ('migrated', 'finalized'):
        raise VolumeError('verify the migrated service first; refusing source removal')
    unlock(state)
    target_volumes(state)
    old = [row['old'] for row in state['sources'] if row['source']]
    existing = set(output('docker', 'volume', 'ls', '--format', '{{.Name}}').splitlines())
    for name in old:
        if name in existing and output('docker', 'ps', '-aq', '--filter', f'volume={name}'):
            raise VolumeError(f'source still referenced by a container: {name}; nothing removed')
    for name in old:
        if name in existing: output('docker', 'volume', 'rm', name)
    run(sys.executable, str(DEPLOY / 'security-check.py'), '--require')
    atomic(DEPLOY / 'secrets' / 'require_encrypted_volumes', '', 0o644)
    state['phase'] = 'finalized'; save(state)
    print('Plaintext source volumes retired; strict PICKET-only volume checks and automatic unlock enabled.')


def close(state):
    if state['phase'] in ('migrated', 'finalized', 'needs_attention', 'writers_starting'):
        os.environ['PICKET_IMAGE'] = state['image']
        compose('--profile', '*', 'stop')
    if mapping(state).exists():
        owned_mapping(state)
        if os.path.ismount(state['mount']): run('umount', state['mount'])
        run('cryptsetup', 'close', state['mapper'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['plan', 'init', 'migrate', 'finalize', 'unlock', 'resume', 'recover', 'close', 'status', 'refresh-guards'])
    parser.add_argument('--size-gib', type=int)
    parser.add_argument('--image', help='recover only: immutable application image recorded with the full storage backup')
    args = parser.parse_args()
    if args.action == 'migrate':
        def interrupted(_signum, _frame): raise KeyboardInterrupt()
        for sig in (signal.SIGTERM, signal.SIGHUP): signal.signal(sig, interrupted)
    os.chdir(DEPLOY)
    if args.action == 'refresh-guards':
        lock_path = DEPLOY / '.rollout.lock'
        try:
            held, expected = os.fstat(9), lock_path.stat()
            inherited = (held.st_dev,held.st_ino) == (expected.st_dev,expected.st_ino)
        except OSError:
            inherited = False
        if inherited:
            # Share rollout's inherited descriptor rather than deadlocking it.
            fcntl.flock(9,fcntl.LOCK_EX | fcntl.LOCK_NB); refresh_guards()
        else:
            with lock_path.open('a') as lock:
                fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB); refresh_guards()
        return
    project, config = project_config()
    if args.action == 'plan':
        for row in inspect_sources(config): print(f'{row["logical"]}: {row["old"]} ({"existing" if row["source"] else "not yet created"})')
        print('Scope: these PICKET volumes only. No disk, partition, Docker daemon or other project is modified.')
        return
    if os.geteuid() != 0: raise VolumeError('this explicit volume operation requires root')
    if args.size_gib is not None and (args.action != 'init' or args.size_gib < 1):
        raise VolumeError('--size-gib is a positive init-only option')
    if args.image is not None and args.action != 'recover':
        raise VolumeError('--image is a recover-only option')
    if args.action == 'recover' and (not args.image or not re.fullmatch(r'ghcr\.io/[a-z0-9._/-]+@sha256:[a-f0-9]{64}', args.image)):
        raise VolumeError('recover requires --image with the immutable digest recorded at backup time')
    lock_path = DEPLOY / '.rollout.lock'
    existed = lock_path.exists()
    with lock_path.open('a') as lock:
        if not existed: os.chown(lock_path, DEPLOY.stat().st_uid, DEPLOY.stat().st_gid)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action == 'init': initialize(project, config, args.size_gib); return
        state = load(project)
        if args.action == 'status': print(f'PICKET volume storage: {state["phase"]}; size {state["size_gib"]} GiB'); return
        if args.action == 'finalize':
            finalize(state)
        elif args.action == 'recover':
            recover(state, args.image)
        else:
            {'migrate': migrate, 'unlock': unlock, 'resume': resume, 'close': close}[args.action](state)
    # ExecStart/ExecStartPost take the same lock in distinct processes.
    if args.action in ('finalize', 'recover'):
        run('systemctl', 'start', f'picket-volumes-{project}.service')


if __name__ == '__main__':
    try: main()
    except KeyboardInterrupt:
        print('PICKET volume operation interrupted; inspect the reported source/target state before retrying.', file=sys.stderr)
        sys.exit(130)
    except (VolumeError, OSError, ValueError, KeyError, TypeError) as error:
        message = str(error) if isinstance(error, VolumeError) else 'volume operation incomplete; source data is not automatically deleted'
        print(f'PICKET VOLUME OPERATION BLOCKED: {message}', file=sys.stderr)
        sys.exit(1)
