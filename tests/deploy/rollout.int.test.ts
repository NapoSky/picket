import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { composeImages } from '@picket/testing';

const execute = promisify(execFile);

it('keeps the PostgreSQL container, start time and data through a rollout despite a changed infrastructure configuration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'picket-rollout-test-'));
  const bin = join(directory, 'bin');
  const dockerPath = (await execute('which', ['docker'])).stdout.trim();
  const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const image = composeImages().postgres!;
  const project = 'picket-rollout-' + randomBytes(6).toString('hex');
  const compose = (...args: string[]) => execute(dockerPath, ['compose', ...args], { cwd: directory });
  const config = {
    name: project,
    services: {
      postgres: {
        image, network_mode: 'none',
        environment: { POSTGRES_DB: 'picket', POSTGRES_HOST_AUTH_METHOD: 'trust', TZ: 'UTC' },
        volumes: ['pgdata:/var/lib/postgresql'],
        healthcheck: {
          test: ['CMD-SHELL', 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres -d picket'],
          interval: '1s', timeout: '3s', retries: 60,
        },
      },
      traefik: { image, network_mode: 'none', init: true, entrypoint: ['sleep', '600'] },
      // These short-lived services exercise real Compose dependency reconciliation.
      backup: { image, network_mode: 'none', entrypoint: ['true'], depends_on: ['postgres'] },
      migrate: { image, network_mode: 'none', entrypoint: ['true'], depends_on: ['postgres'] },
      'deploy-commands': { image, network_mode: 'none', entrypoint: ['true'], depends_on: ['postgres'] },
      'operations-exporter': { image, network_mode: 'none', init: true, entrypoint: ['sleep', '600'], depends_on: ['postgres'] },
    },
    volumes: { pgdata: {} },
  };
  try {
    await mkdir(bin);
    await writeFile(join(directory, 'compose.yml'), JSON.stringify(config));
    for (const script of ['rollout.sh', 'backup.sh']) await cp(resolve('deploy', script), join(directory, script));
    // Host encryption is verified separately with fault-injection tests; CI's
    // disposable Docker storage does not assert production disk encryption.
    await writeFile(join(directory, 'security-check.py'), 'print("test host security preflight")\n');
    await mkdir(join(directory, 'secrets'));
    await writeFile(join(directory, 'secrets', 'require_encrypted_volumes'), '');
    await compose('up', '-d', '--wait', 'postgres');
    const id = (await compose('ps', '-q', 'postgres')).stdout.trim();
    const started = (await execute(dockerPath, ['inspect', '--format', '{{.State.StartedAt}}', id])).stdout;
    await compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'picket', '-c',
      "CREATE TABLE preserved_history(id int); INSERT INTO preserved_history VALUES(31195)");
    // Both TZ values mean UTC, but Compose would recreate the database to apply
    // this configuration change unless every deployment entry point is guarded.
    config.services.postgres.environment.TZ = 'Etc/UTC';
    await writeFile(join(directory, 'compose.yml'), JSON.stringify(config));
    await writeFile(join(bin, 'docker'), [
      '#!/bin/sh', 'case "$*" in',
      '  "compose pull "*|"compose build "*|"rollout "*|"compose exec -T postgres sh "*) exit 0 ;;',
      '  "compose exec -T picket node -p "*) printf "previous-image"; exit 0 ;;',
      'esac', `exec ${shellQuote(dockerPath)} "$@"`, '',
    ].join('\n'), { mode: 0o755 });
    // Application replica switching and image fetching are outside this regression;
    // all Compose starts, one-offs and monitoring restarts below are real.
    await execute('sh', [join(directory, 'rollout.sh'), image], {
      env: { ...process.env, PATH: bin + ':' + process.env.PATH },
    });
    expect((await compose('ps', '-q', 'postgres')).stdout.trim()).toBe(id);
    expect((await execute(dockerPath, ['inspect', '--format', '{{.State.StartedAt}}', id])).stdout).toBe(started);
    expect((await compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'picket', '-Atqc',
      'SELECT id FROM preserved_history')).stdout.trim()).toBe('31195');
  } finally {
    await compose('down', '--volumes', '--remove-orphans');
    await rm(directory, { recursive: true, force: true });
  }
}, 90_000);

it('writes backups as the supplied deployment owner on an existing private volume with all capabilities dropped', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'picket-backup-owner-test-'));
  const project = 'picket-backup-owner-' + randomBytes(6).toString('hex');
  const image = composeImages().postgres!;
  const volume = project + '-data';
  const uid = String(process.getuid!() + 10000), gid = String(process.getgid!() + 10000);
  try {
    await cp(resolve('deploy/backup.sh'), join(directory, 'backup.sh'));
    await writeFile(join(directory, 'compose.yml'), JSON.stringify({ name: project, services: {
      backup: { image, network_mode: 'none', cap_drop: ['ALL'],
        user: '${PICKET_BACKUP_UID}:${PICKET_BACKUP_GID}', volumes: ['data:/backups'],
        entrypoint: ['sh', '-c', 'chmod 700 /backups && touch /backups/verified-owner && id -u'],
      },
    }, volumes: { data: { name: volume } } }));
    await execute('docker', ['volume', 'create', volume]);
    await execute('docker', ['run', '--rm', '--network', 'none', '--mount', `type=volume,source=${volume},target=/backups`,
      '--entrypoint', 'sh', image, '-c', 'chown "$1:$2" /backups && chmod 700 /backups', 'setup', uid, gid]);
    const result = await execute('sh', [join(directory, 'backup.sh'), 'pre-migration'], {
      env: { ...process.env, PICKET_BACKUP_UID: uid, PICKET_BACKUP_GID: gid },
    });
    expect(result.stdout.trim()).toBe(uid);
  } finally {
    await execute('docker', ['compose', '--file', join(directory, 'compose.yml'), 'down', '--volumes', '--remove-orphans'], {
      env: { ...process.env, PICKET_BACKUP_UID: uid, PICKET_BACKUP_GID: gid },
    }).catch(() => undefined);
    await execute('docker', ['volume', 'rm', volume]).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
