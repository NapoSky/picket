import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, writeFile, cp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const source = resolve('deploy');

describe('deployment backups', () => {
  let directory: string;
  let deploy: string;
  let backups: string;
  let bin: string;
  let env: NodeJS.ProcessEnv;

  const calls = async () => (await readFile(join(directory, 'calls'), 'utf8')).trim().split('\n');
  const run = (script: string, arg: string) => execute(join(deploy, script), [arg], { env });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'picket-backup-test-'));
    deploy = join(directory, 'deploy');
    backups = join(directory, 'backups');
    bin = join(directory, 'bin');
    await Promise.all([mkdir(deploy), mkdir(backups), mkdir(bin)]);
    await mkdir(join(deploy, 'secrets'));
    await writeFile(join(deploy, 'secrets', 'require_encrypted_volumes'), '');
    for (const name of ['rollout.sh', 'backup.sh']) await cp(join(source, name), join(deploy, name));
    // Disk encryption has its own process-boundary tests. Keep these backup
    // failure-injection tests focused on the subsequent encrypted dump chain.
    await writeFile(join(deploy, 'security-check.py'), [
      'import os', 'with open(os.environ["TEST_CALLS"],"a") as log: log.write("security-preflight\\n")', '',
    ].join('\n'));
    await writeFile(join(deploy, 'encrypted-volumes.py'),[
      'import os','with open(os.environ["TEST_CALLS"],"a") as log: log.write("refresh-volume-guards\\n")','',
    ].join('\n'));
    await cp(join(source, 'backup'), join(deploy, 'backup'), { recursive: true });
    await writeFile(join(deploy, 'password'), 'unused-test-password');
    await writeFile(join(deploy, 'recipients'), 'age1publicrecipient\n');
    await writeFile(join(directory, 'calls'), '');
    // Fault injection at the process boundary. This fake encoder is NOT a cryptography test.
    await writeFile(join(bin, 'age'), '#!/bin/sh\n[ "${FAIL_ENCRYPT:-0}" = 0 ] || exit 1\nbase64\n', { mode: 0o755 });
    await writeFile(join(bin, 'pg_dump'), [
      '#!/bin/sh', 'printf "%s\\n" "pg_dump $*" >> "$TEST_CALLS"',
      'printf "complete database archive"', '[ "${FAIL_DUMP:-0}" = 0 ]', '',
    ].join('\n'), { mode: 0o755 });
    await writeFile(join(bin, 'docker'), [
      '#!/bin/bash', 'printf "%s\\n" "$*" >> "$TEST_CALLS"',
      'printf "%s:%s\\n" "$PICKET_BACKUP_UID" "$PICKET_BACKUP_GID" >> "$TEST_IDENTITIES"', 'case "$*" in',
      '  "compose exec -T picket node -p "*) printf "%s" "${TEST_RUNNING_IMAGE:-}" ;;',
      '  "compose config --services") printf "postgres\\npicket\\npicket-stats\\noperations-exporter\\nprometheus\\n" ;;',
      '  "compose run --rm -T backup "*|"compose run --rm -T --no-deps backup "*) exec "$TEST_RUNNER" "${@: -1}" ;;',
      '  *) exit 0 ;;', 'esac', '',
    ].join('\n'), { mode: 0o755 });
    env = { ...process.env, PATH: bin + ':' + process.env.PATH, TEST_CALLS: join(directory, 'calls'), TEST_IDENTITIES: join(directory, 'identities'), TEST_RUNNER: join(deploy, 'backup', 'run.sh'), BACKUP_DIR: backups, BACKUP_RECIPIENTS_FILE: join(deploy, 'recipients'), POSTGRES_PASSWORD_FILE: join(deploy, 'password'), PGDATABASE: 'picket', PICKET_BACKUP_UID: '9999', PICKET_BACKUP_GID: '9999' };
  });

  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('verifies and atomically publishes the backup before migration and rollout', async () => {
    await run('rollout.sh', 'ghcr.io/example/picket@sha256:' + 'a'.repeat(64));
    const recorded = await calls();
    const dump = recorded.findIndex((call) => call.includes('pg_dump'));
    const migration = recorded.findIndex((call) => call.endsWith('run --rm --no-deps migrate'));
    const rollout = recorded.findIndex((call) => call.startsWith('rollout '));
    expect(recorded[0]).toBe('security-preflight');
    expect(dump).toBeGreaterThanOrEqual(0);
    expect(dump).toBeLessThan(migration);
    expect(migration).toBeLessThan(rollout);
    const statsRollout = recorded.indexOf('rollout -f compose.yml picket-stats');
    expect(statsRollout).toBeGreaterThan(rollout);
    expect(recorded).toContain('compose pull picket picket-stats');
    expect(recorded[dump]).toContain('--username=postgres --dbname=picket --format=custom');
    for(const table of ['stats_voice_*','stats_admin_*','stats_users','stats_channels','stats_web_sessions','stats_oauth_states']) expect(recorded[dump]).toContain(`--exclude-table-data=public.${table}`);
    const names = (await readdir(backups)).filter((name) => name.startsWith('picket-'));
    expect(names).toHaveLength(1);
    const snapshot = join(backups, names[0]!);
    expect(names[0]).not.toContain('.partial');
    await execute('sha256sum', ['--check', 'picket.dump.age.sha256'], { cwd: snapshot });
    expect(await readFile(join(snapshot, 'manifest.txt'), 'utf8')).toContain('reason=pre-migration');
  });

  it.each(['daily', 'pre-migration', 'prune'])('runs %s without recreating or starting database dependencies', async (reason) => {
    await run('backup.sh', reason);
    expect(await calls()).toContain(`compose run --rm -T --no-deps backup ${reason}`);
    expect((await calls()).some(call => call.startsWith('compose up '))).toBe(false);
  });

  it('preserves existing infrastructure and prevents every auxiliary deployment command from reconciling database dependencies', async () => {
    await run('rollout.sh', 'image');
    const recorded = await calls();
    expect(recorded).toContain('compose up -d --wait --no-recreate postgres traefik');
    expect(recorded).toContain('compose run --rm --no-deps migrate');
    expect(recorded).toContain('compose run --rm --no-deps deploy-commands');
    expect(recorded).toContain('compose up -d --no-deps operations-exporter prometheus');
    for (const call of recorded.filter(call => call.startsWith('compose run ') || call.startsWith('compose up '))) {
      expect(call).toMatch(/--no-deps|--no-recreate/);
    }
  });

  it('keeps the encrypted volume override for both rolling services without recreating PostgreSQL', async () => {
    await writeFile(join(deploy,'secrets','encrypted_volumes_active'),'');
    await writeFile(join(deploy,'compose.encrypted.yml'),'{}');
    await run('rollout.sh','image');
    const recorded=await calls();
    expect(recorded).toContain('refresh-volume-guards');
    expect(recorded.indexOf('refresh-volume-guards')).toBeGreaterThan(recorded.indexOf('compose pull picket picket-stats'));
    expect(recorded.indexOf('refresh-volume-guards')).toBeLessThan(recorded.indexOf('compose up -d --wait --no-recreate postgres traefik'));
    expect(recorded).toContain('rollout -f compose.yml -f compose.encrypted.yml picket');
    expect(recorded).toContain('rollout -f compose.yml -f compose.encrypted.yml picket-stats');
    expect(recorded).toContain('compose up -d --wait --no-recreate postgres traefik');
  });

  it.each([
    ['backup.sh', 'daily'], ['backup.sh', 'start'], ['rollout.sh', 'image'],
  ])('passes the deployment user identity dynamically from %s (%s), leaving .env untouched', async (script, arg) => {
    const dotenv = 'PICKET_IMAGE=existing-image\nPICKET_BACKUP_UID=9999\nPICKET_BACKUP_GID=9999\n';
    await writeFile(join(deploy, '.env'), dotenv);
    delete env.PICKET_BACKUP_UID;
    delete env.PICKET_BACKUP_GID;
    await run(script, arg);
    const identities = (await readFile(env.TEST_IDENTITIES!, 'utf8')).trim().split('\n');
    expect(identities.length).toBeGreaterThan(0);
    expect(new Set(identities)).toEqual(new Set([`${process.getuid!()}:${process.getgid!()}`]));
    expect(await readFile(join(deploy, '.env'), 'utf8')).toBe(dotenv);
    if (arg === 'start') expect(await calls()).toEqual(['compose up -d --no-deps backup']);
  });

  it('keeps the deployment owner supplied by root volume maintenance instead of replacing it with the caller', async () => {
    env.PICKET_BACKUP_UID = String(process.getuid!() + 10000);
    env.PICKET_BACKUP_GID = String(process.getgid!() + 10000);
    await run('backup.sh', 'pre-migration');
    expect(new Set((await readFile(env.TEST_IDENTITIES!, 'utf8')).trim().split('\n'))).toEqual(new Set([`${env.PICKET_BACKUP_UID}:${env.PICKET_BACKUP_GID}`]));
    expect(await calls()).toContain('compose run --rm -T --no-deps backup pre-migration');
  });

  it.each(['FAIL_DUMP', 'FAIL_ENCRYPT'])('aborts before migration when %s fails, and removes partial archives', async (failure) => {
    env[failure] = '1';
    await expect(run('rollout.sh', 'image')).rejects.toThrow();
    expect((await calls()).some((call) => call.includes('run --rm --no-deps migrate') || call.startsWith('rollout '))).toBe(false);
    expect((await readdir(backups)).filter((name) => name.startsWith('picket-'))).toEqual([]);
  });

  it('refuses missing public recipients or a private encryption identity before migration', async () => {
    await rm(join(deploy, 'recipients'));
    await expect(run('rollout.sh', 'image')).rejects.toThrow();
    await writeFile(join(deploy, 'recipients'), 'AGE-SECRET-KEY-PRIVATE\n');
    await expect(run('rollout.sh', 'image')).rejects.toThrow();
    expect((await calls()).some((call) => call.includes('run --rm --no-deps migrate'))).toBe(false);
  });

  it('records the image serving before migration, rather than the target image, and starts daily backups', async () => {
    env.TEST_RUNNING_IMAGE = 'ghcr.io/example/picket@sha256:' + 'a'.repeat(64);
    const target = 'ghcr.io/example/picket@sha256:' + 'b'.repeat(64);
    await run('rollout.sh', target);
    const snapshot = (await readdir(backups)).find(name => name.startsWith('picket-'))!;
    const manifest = await readFile(join(backups, snapshot, 'manifest.txt'), 'utf8');
    expect(manifest).toContain(`image=${env.TEST_RUNNING_IMAGE}`);
    expect(manifest).not.toContain(target);
    expect(await calls()).toContain('compose up -d --no-deps backup');
  });

  it('records the running immutable image for a manual backup even when .env still selects another image',async()=>{
    env.BACKUP_SOURCE_IMAGE='';env.TEST_RUNNING_IMAGE='ghcr.io/example/picket@sha256:'+'c'.repeat(64);
    await writeFile(join(deploy,'.env'),'PICKET_IMAGE=ghcr.io/example/picket:latest\n');
    await run('backup.sh','daily');
    const snapshot=(await readdir(backups)).find(name=>name.startsWith('picket-'))!;
    expect(await readFile(join(backups,snapshot,'manifest.txt'),'utf8')).toContain(`image=${env.TEST_RUNNING_IMAGE}`);
  });

  it('keeps the first unresolved backup failure across retries and clears it only after success', async () => {
    env.FAIL_DUMP = '1';
    await expect(run('backup.sh', 'daily')).rejects.toThrow();
    const original = String(Math.floor(Date.now() / 1000) - 7200);
    await writeFile(join(backups, '.failure-since'), original);
    await expect(run('backup.sh', 'daily')).rejects.toThrow();
    expect(await readFile(join(backups, '.failure-since'), 'utf8')).toBe(original);
    expect(Number(await readFile(join(backups, '.last-failure'), 'utf8'))).toBeGreaterThan(Number(original));
    env.FAIL_DUMP = '0';
    await run('backup.sh', 'daily');
    expect(await readdir(backups)).not.toContain('.failure-since');
    expect(Number(await readFile(join(backups, '.last-duration'), 'utf8'))).toBeGreaterThanOrEqual(0);
  });

  it('detects a corrupt write using the hash of the ciphertext stream', async () => {
    await writeFile(join(bin, 'tee'), '#!/bin/sh\ncat\nprintf corrupt > "$1"\n', { mode: 0o755 });
    await expect(run('rollout.sh', 'image')).rejects.toThrow(/read-back verification/);
    expect((await readdir(backups)).filter((name) => name.startsWith('picket-'))).toEqual([]);
    expect((await calls()).some((call) => call.includes('run --rm --no-deps migrate'))).toBe(false);
  });

  it('expires old snapshots even if the daily dump fails, and preserves unrelated paths and symlinks', async () => {
    const old = 'picket-20200101T000000Z-12345678';
    const recent = 'picket-20990101T000000Z-12345678';
    await Promise.all([mkdir(join(backups, old)), mkdir(join(backups, recent)), mkdir(join(backups, 'personal-files'))]);
    await symlink(join(backups, 'personal-files'), join(backups, 'picket-20200101T000000Z-abcdefgh'));
    env.FAIL_DUMP = '1';
    await expect(run('backup.sh', 'daily')).rejects.toThrow();
    expect((await readdir(backups)).filter((name) => !name.startsWith('.')).sort()).toEqual(['personal-files', 'picket-20200101T000000Z-abcdefgh', recent]);
  });

  const seedSnapshots = async (count: number) => {
    const names = Array.from({ length: count }, (_, index) => {
      const stamp = new Date(Date.now() - (index + 1) * 60 * 60 * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      return `picket-${stamp}-${String(index).padStart(8, '0')}`;
    });
    await Promise.all(names.map((name) => mkdir(join(backups, name))));
    return names;
  };

  it('prunes to the five newest complete snapshots without counting partial archives', async () => {
    const names = await seedSnapshots(8);
    const partial = `${names[0]}.partial`;
    await mkdir(join(backups, partial));
    await run('backup.sh', 'prune');
    expect((await readdir(backups)).filter((name) => name.startsWith('picket-')).sort()).toEqual([...names.slice(0, 5), partial].sort());
  });

  it.each(['daily', 'pre-migration'])('rotates the oldest backup after a successful %s backup', async (reason) => {
    const names = await seedSnapshots(5);
    await run('backup.sh', reason);
    const retained = (await readdir(backups)).filter((name) => name.startsWith('picket-'));
    expect(retained).toHaveLength(5);
    expect(retained).toEqual(expect.arrayContaining(names.slice(0, 4)));
    expect(retained).not.toContain(names[4]);
    const published = retained.find((name) => !names.includes(name))!;
    await execute('sha256sum', ['--check', 'picket.dump.age.sha256'], { cwd: join(backups, published) });
  });

  it.each(['FAIL_DUMP', 'FAIL_ENCRYPT'])('preserves five existing backups when %s fails', async (failure) => {
    const names = await seedSnapshots(5);
    env[failure] = '1';
    await expect(run('backup.sh', 'daily')).rejects.toThrow();
    expect((await readdir(backups)).filter((name) => name.startsWith('picket-')).sort()).toEqual(names.sort());
  });

  it('serialises manual deployments before any Docker or database work', async () => {
    // Hold the production lock in a separate process until the second invocation exits.
    const blocker = execFile('flock', [join(deploy, '.rollout.lock'), 'sh', '-c', 'echo locked; read release']);
    await new Promise<void>((resolveReady) => blocker.stdout!.once('data', () => resolveReady()));
    try {
      await expect(run('rollout.sh', 'image')).rejects.toThrow(/already running/);
      expect(await calls()).toEqual(['']);
    } finally { blocker.stdin!.end('release\n'); }
  });

  it('keeps 03:30 Europe/Paris across spring and autumn clock changes', async () => {
    const code = [
      'import sys,datetime', 'sys.path.insert(0,sys.argv[1])', 'from schedule import next_run,ZONE',
      'for raw in ["2026-03-28T04:00:00+01:00", "2026-10-24T04:00:00+02:00"]:',
      '  now=datetime.datetime.fromisoformat(raw).astimezone(ZONE)',
      '  print(next_run(now).isoformat())',
    ].join('\n');
    const result = await execute('python3', ['-c', code, join(source, 'backup')]);
    expect(result.stdout.trim().split('\n')).toEqual(['2026-03-29T03:30:00+02:00', '2026-10-25T03:30:00+01:00']);
  });
});
