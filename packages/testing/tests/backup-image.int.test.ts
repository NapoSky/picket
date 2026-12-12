import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from 'testcontainers';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { composeImages, createTestDatabase, queryAsAdmin, ADMIN_URL_ENV, APP_ROLE, APP_PASSWORD, MIGRATOR_ROLE, MIGRATOR_PASSWORD, type TestDatabase } from '@picket/testing';

// Build the actual production backup image; no fake encoder or export implementation.
describe.each(['postgres:18-alpine', composeImages().postgres!])('encrypted backup and upgrade from %s to production PostgreSQL', (sourceImage) => {
  let source: TestDatabase;
  let destination: TestDatabase;
  let backup: StartedTestContainer;
  let postgres: StartedPostgreSqlContainer;
  let restoredPostgres: StartedPostgreSqlContainer;
  let network: StartedNetwork;
  let previousAdminUrl: string | undefined;
  let identity: string;
  let archive: string;

  beforeAll(async () => {
    // Dedicated cluster: dumping shared catalogs must not block concurrent DROP DATABASE
    // in other integration suites.
    network = await new Network().start();
    postgres = await new PostgreSqlContainer(sourceImage).withNetwork(network).withNetworkAliases('source')
      .withUsername('postgres')
      .withPassword('postgres').withDatabase('postgres').start();
    restoredPostgres = await new PostgreSqlContainer(composeImages().postgres!).withNetwork(network).withNetworkAliases('destination')
      .withUsername('postgres').withPassword('postgres').withDatabase('postgres').start();
    previousAdminUrl = process.env[ADMIN_URL_ENV];
    for (const cluster of [postgres, restoredPostgres]) {
      const admin = new Client({ connectionString: cluster.getConnectionUri() });
      await admin.connect();
      try {
        await admin.query(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
        await admin.query(`CREATE ROLE ${MIGRATOR_ROLE} LOGIN PASSWORD '${MIGRATOR_PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEDB`);
      } finally { await admin.end(); }
    }
    process.env[ADMIN_URL_ENV] = postgres.getConnectionUri();
    source = await createTestDatabase();
    process.env[ADMIN_URL_ENV] = restoredPostgres.getConnectionUri();
    destination = await createTestDatabase({ migrate: false });
    const image = await GenericContainer.fromDockerfile(resolve('deploy/backup'))
      .withBuildkit().withCache(true).build('picket-backup-test:' + randomBytes(4).toString('hex'));
    backup = await image.withNetwork(network)
      .withEnvironment({
        PGHOST: 'source', PGDATABASE: new URL(source.adminUrl.reveal()).pathname.slice(1),
        BACKUP_DIR: '/tmp/backups', BACKUP_RECIPIENTS_FILE: '/tmp/recipients', POSTGRES_PASSWORD_FILE: '/tmp/pg-password',
      })
      .withCopyContentToContainer([{ content: 'postgres', target: '/tmp/pg-password' }])
      .withEntrypoint(['/bin/sh']).withCommand(['-c', 'echo ready; sleep 300'])
      .withWaitStrategy(Wait.forLogMessage('ready')).start();
    // Generate an ephemeral test identity, then remove it before taking the backup.
    // Production init generates both keys; the operator moves the private identity
    // to a vault before normal operation. The backup service receives only public keys.
    const keys = await backup.exec(['sh', '-c', 'age-keygen -o /tmp/identity 2>/dev/null && age-keygen -y /tmp/identity > /tmp/recipients && cat /tmp/identity && rm /tmp/identity']);
    expect(keys.exitCode).toBe(0);
    identity = keys.stdout;
  }, 120_000);

  afterAll(async () => {
    await backup?.stop();
    await destination?.drop();
    await source?.drop();
    await postgres?.stop();
    await restoredPostgres?.stop();
    await network?.stop();
    if (previousAdminUrl !== undefined) process.env[ADMIN_URL_ENV] = previousAdminUrl;
    else delete process.env[ADMIN_URL_ENV];
  });

  it('restores a consistent snapshot under concurrent writes, including both servers and database protections', async () => {
    await queryAsAdmin(source, "INSERT INTO guild_settings (guild_id, locale) VALUES ('700000000000000001','fr'), ('700000000000000002','de')");
    await queryAsAdmin(source, 'CREATE TABLE aaa_snapshot (v int); CREATE TABLE zzz_snapshot (v int); INSERT INTO aaa_snapshot VALUES (0); INSERT INTO zzz_snapshot VALUES (0)');
    let writing = true;
    const writer = (async () => { while (writing) {
      await queryAsAdmin(source, 'BEGIN; UPDATE aaa_snapshot SET v = v + 1; UPDATE zzz_snapshot SET v = v + 1; COMMIT;');
    } })();
    try {
      const dump = await backup.exec(['./run.sh', 'pre-migration']);
      if (dump.exitCode !== 0) throw new Error(dump.output);
    } finally { writing = false; await writer; }
    const files = await backup.exec(['sh', '-c', 'ls /tmp/backups/picket-*/picket.dump.age']);
    expect(files.exitCode).toBe(0);
    archive = files.stdout.trim();
    expect((await backup.exec(['test', '!', '-f', '/tmp/identity'])).exitCode).toBe(0);
    expect((await backup.exec(['head', '-c', '22', archive])).stdout).toBe('age-encryption.org/v1\n');
    expect((await backup.exec(['sh', '-c', 'cd "$(dirname "$1")" && sha256sum --check picket.dump.age.sha256', 'sh', archive])).exitCode).toBe(0);
    // Only the restoring environment receives the private identity.
    await backup.copyContentToContainer([{ content: identity, target: '/tmp/restore-identity' }]);
    const restoredName = new URL(destination.adminUrl.reveal()).pathname.slice(1);
    const restore = await backup.exec(['env', 'PGHOST=destination', 'bash', '-c', 'set -o pipefail; export PGPASSWORD="$(cat /tmp/pg-password)"; age --decrypt -i /tmp/restore-identity "$1" | pg_restore --exit-on-error --username=postgres --dbname="$2"', 'bash', archive, restoredName]);
    if (restore.exitCode !== 0) throw new Error(restore.output);
    await backup.exec(['rm', '/tmp/restore-identity']);
    expect(await queryAsAdmin(destination, 'SELECT v FROM aaa_snapshot')).toEqual(await queryAsAdmin(destination, 'SELECT v FROM zzz_snapshot'));
    expect(await queryAsAdmin(destination, 'SELECT guild_id, locale FROM guild_settings ORDER BY guild_id')).toEqual([
      { guild_id: '700000000000000001', locale: 'fr' }, { guild_id: '700000000000000002', locale: 'de' },
    ]);
    expect(await queryAsAdmin(destination, "SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname='guild_settings'")).toEqual(await queryAsAdmin(source, "SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname='guild_settings'"));
    expect(await queryAsAdmin(destination, "SELECT count(*)::int AS count FROM pg_policies WHERE schemaname='public'")).toEqual(await queryAsAdmin(source, "SELECT count(*)::int AS count FROM pg_policies WHERE schemaname='public'"));
    expect(await queryAsAdmin(destination, "SELECT count(*)::int AS count FROM pg_proc WHERE proname='purge_guild'")).toEqual([{ count: 1 }]);
    expect(await queryAsAdmin(destination, "SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_name='guild_audit_log' ORDER BY grantee, privilege_type")).toEqual(await queryAsAdmin(source, "SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_name='guild_audit_log' ORDER BY grantee, privilege_type"));
    expect(await destination.handle.db.selectFrom('guild_settings').selectAll().execute()).toEqual([]);
    const { GuildId } = await import('@picket/kernel');
    const { withTenant } = await import('@picket/persistence');
    expect(await withTenant(destination.handle.db, GuildId.assert('700000000000000001'), (trx) => trx.selectFrom('guild_settings').select('locale').execute())).toEqual([{ locale: 'fr' }]);
  });

  it('restores with the production helper, refuses a non-empty target and never leaves a plaintext dump', async () => {
    const target = await createTestDatabase({ migrate: false });
    try {
      await backup.exec(['mkdir', '-p', '/restore'], { user: '0' });
      await backup.exec(['ln', '-s', archive.slice(0, archive.lastIndexOf('/')), '/restore/archive'], { user: '0' });
      await backup.copyContentToContainer([{ content: identity, target: '/restore/identity' }]);
      const name = new URL(target.adminUrl.reveal()).pathname.slice(1);
      const command = ['env', 'PGHOST=destination', `PGDATABASE=${name}`, 'bash', './restore.sh'];
      const result = await backup.exec(command, { user: '0' });
      if (result.exitCode !== 0) throw new Error(result.output);
      expect(result.stdout).toContain('tenant isolation verified');
      expect(await queryAsAdmin(target, 'SELECT count(*)::int AS n FROM guild_settings')).toEqual([{ n: 2 }]);
      const repeated = await backup.exec(command, { user: '0' });
      expect(repeated.exitCode).not.toBe(0);
      expect(repeated.output).toContain('target database is not empty');
      const files = await backup.exec(['sh', '-c', 'find /restore -type f']);
      expect(files.stdout.trim().split('\n')).toEqual(['/restore/identity']);
    } finally { await backup.exec(['rm', '-f', '/restore/identity'], { user: '0' }); await target.drop(); }
  });

  it('detects a corrupted encrypted archive without requiring the private identity', async () => {
    const check = await backup.exec(['sh', '-c', 'printf corruption >> "$1"; cd "$(dirname "$1")"; sha256sum --check picket.dump.age.sha256', 'sh', archive]);
    expect(check.exitCode).not.toBe(0);
  });

  if (sourceImage === 'postgres:18-alpine') it('restores a legacy pg_dump 18 archive using the PostgreSQL 19 recovery tools', async () => {
    const target = await createTestDatabase({ migrate: false });
    const dump = spawn('docker', ['exec', postgres.getId(), 'pg_dump', '--username=postgres', '--format=custom',
      '--dbname=' + new URL(source.adminUrl.reveal()).pathname.slice(1)]);
    const encrypt = spawn('docker', ['exec', '-i', backup.getId(), 'sh', '-c',
      'age --encrypt --recipients-file /tmp/recipients > /tmp/legacy.dump.age']);
    const dumped = once(dump, 'close');
    const encrypted = once(encrypt, 'close');
    try {
      // The old client's binary archive goes directly into encryption, never to a plaintext file.
      await pipeline(dump.stdout, encrypt.stdin);
      expect((await dumped)[0]).toBe(0);
      expect((await encrypted)[0]).toBe(0);
      await backup.copyContentToContainer([{ content: identity, target: '/tmp/legacy-identity' }]);
      const restored = await backup.exec(['env', 'PGHOST=destination', 'bash', '-c',
        'set -o pipefail; export PGPASSWORD="$(cat /tmp/pg-password)"; age --decrypt -i /tmp/legacy-identity /tmp/legacy.dump.age | pg_restore --exit-on-error --username=postgres --dbname="$1"',
        'bash', new URL(target.adminUrl.reveal()).pathname.slice(1)]);
      if (restored.exitCode !== 0) throw new Error(restored.output);
      expect(await queryAsAdmin(target, 'SELECT count(*)::int AS n FROM guild_settings')).toEqual([{ n: 2 }]);
      expect(await target.handle.db.selectFrom('guild_settings').selectAll().execute()).toEqual([]);
      expect(await queryAsAdmin(target, "SELECT relrowsecurity,relforcerowsecurity,pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname='guild_settings'"))
        .toEqual([{ relrowsecurity: true, relforcerowsecurity: true, owner: MIGRATOR_ROLE }]);
    } finally {
      dump.kill(); encrypt.kill();
      await backup.exec(['rm', '-f', '/tmp/legacy-identity', '/tmp/legacy.dump.age']);
      await target.drop();
    }
  }, 20_000);

  if (sourceImage === 'postgres:18-alpine') it('transfers all statistics during a planned upgrade, refuses a non-empty target and rolls back an interrupted dump', async () => {
    const target = await createTestDatabase({ migrate: false });
    const incomplete = await createTestDatabase({ migrate: false });
    const directory = await mkdtemp(join(tmpdir(), 'picket-transfer-test-'));
    const execute = promisify(execFile);
    const command = [resolve('deploy/transfer-database.sh'), postgres.getId(), restoredPostgres.getId(),
      new URL(source.adminUrl.reveal()).pathname.slice(1), new URL(target.adminUrl.reveal()).pathname.slice(1)];
    try {
      await queryAsAdmin(source, `INSERT INTO stats_voice_segments
        (id,guild_id,user_id,channel_id,shard_id,started_at,ended_at,confirmed_through,quality)
        VALUES ('upgrade-history','700000000000000001','800000000000000001','900000000000000001',0,
          now()-interval '2 hours',now()-interval '1 hour',now()-interval '1 hour','observed');
        INSERT INTO stats_voice_events VALUES ('upgrade-event','700000000000000001','800000000000000001','900000000000000001',NULL,now()-interval '2 hours','join','observed');
        INSERT INTO stats_users VALUES ('700000000000000001','800000000000000001','Participant',now()-interval '1 hour');
        INSERT INTO stats_channels VALUES ('700000000000000001','900000000000000001','Vocal',now()-interval '1 hour')`);
      const transferred = await execute('bash', command);
      expect(transferred.stdout).toContain('Full database transfer committed: segments=1 events=1 users=1 channels=1 guilds=2');
      for (const table of ['stats_voice_segments', 'stats_voice_events', 'stats_users', 'stats_channels']) {
        expect(await queryAsAdmin(target, `SELECT * FROM ${table}`)).toEqual(await queryAsAdmin(source, `SELECT * FROM ${table}`));
      }
      expect(await queryAsAdmin(target, 'SELECT dirty FROM picket_stats_admin_status()')).toEqual([{ dirty: false }]);
      expect(await queryAsAdmin(target, "SELECT pg_get_userbyid(relowner) AS owner,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relname='guild_settings'"))
        .toEqual([{ owner: MIGRATOR_ROLE, relrowsecurity: true, relforcerowsecurity: true }]);
      await expect(execute('bash', command)).rejects.toThrow(/target database is not empty/);

      // Real PostgreSQL consumes a valid but incomplete SQL stream; an export failure
      // must leave no tables behind instead of committing on EOF.
      const dockerPath = (await execute('which', ['docker'])).stdout.trim();
      await writeFile(join(directory, 'docker'), [
        '#!/bin/sh', 'if [ "$1" = exec ] && [ "$3" = pg_dump ]; then',
        '  printf "CREATE TABLE partial_transfer(id int);\\nINSERT INTO partial_transfer VALUES(1);\\n"',
        '  exit 1', 'fi', `exec '${dockerPath.replace(/'/g, "'\\''")}' "$@"`, '',
      ].join('\n'), { mode: 0o755 });
      const interrupted = [...command.slice(0, -1), new URL(incomplete.adminUrl.reveal()).pathname.slice(1)];
      await expect(execute('bash', interrupted, { env: { ...process.env, PATH: directory + ':' + process.env.PATH } })).rejects.toThrow();
      expect(await queryAsAdmin(incomplete, "SELECT to_regclass('public.partial_transfer') AS table_name")).toEqual([{ table_name: null }]);
    } finally { await rm(directory, { recursive: true, force: true }); await target.drop(); await incomplete.drop(); }
  }, 30_000);

  it('rejects an application-role dump instead of silently omitting servers protected by RLS', async () => {
    const dump = await backup.exec(['env', 'PGPASSWORD=picket_app_test', 'pg_dump', '--username=picket_app', '--table=guild_settings']);
    expect(dump.exitCode).not.toBe(0);
    expect(dump.output).toContain('row-level security');
  });
});
