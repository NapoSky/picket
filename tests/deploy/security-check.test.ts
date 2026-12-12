import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
describe('opt-in PICKET volume security preflight', () => {
  let directory: string, bin: string, root: string, env: NodeJS.ProcessEnv;
  let fixture: Record<string, unknown>;
  const run = async (required = true) => {
    await writeFile(join(directory, 'fixture.json'), JSON.stringify(fixture));
    return execute('python3', [join(directory, 'security-check.py'), ...(required ? ['--require'] : [])], { env });
  };
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'picket-host-security-'));
    bin = join(directory, 'bin'); root = join(directory, 'docker');
    await Promise.all([mkdir(bin), mkdir(root), mkdir(join(directory, 'secrets'), { mode: 0o755 })]);
    await cp(resolve('deploy/security-check.py'), join(directory, 'security-check.py'));
    await writeFile(join(directory, '.env'), 'private-webhook=synthetic-secret', { mode: 0o644 });
    await writeFile(join(directory, 'secrets', 'database_url'), 'synthetic-database-secret', { mode: 0o644 });
    fixture = { root, endpoint: 'unix:///var/run/docker.sock', fs: 'ecryptfs',
      mounts: [], volumes: ['picket_pgdata19', 'picket_pgdata', 'picket_pgdata18_recovery'],
      block: [{ name: '/dev/mapper/encrypted', type: 'crypt' }], options: {}, mountOptions:'rw', binds: [] };
    const python = (await execute('sh', ['-c', 'command -v python3'])).stdout.trim();
    // Only host-inspection commands are replaced. The checker has no bypass flag.
    const inspector = `#!${python}
import json,os,sys
f=json.load(open(os.environ['TEST_SECURITY_FIXTURE']))
name=os.path.basename(sys.argv[0]); a=sys.argv[1:]
if a[:3]==['compose','--profile','*']: a=['compose']+a[3:]
with open(os.environ['TEST_SECURITY_CALLS'],'a') as log: log.write(name+' '+' '.join(a)+'\\n')
if name=='findmnt': out={'filesystems':[{'target':'/','source':'/dev/mapper/encrypted','fstype':f['fs'],'options':f['mountOptions']}]+f['mounts']}
elif name=='lsblk': out={'blockdevices':f['block']}
elif a==['context','inspect']: out=[{'Endpoints':{'docker':{'Host':f['endpoint']}}}]
elif a[:2]==['info','--format']: print(f['root'] if 'DockerRootDir' in a[2] else 'json-file'); sys.exit()
elif a[:3]==['compose','config','--format']: out={'name':'picket','volumes':{'pgdata':{'name':'picket_pgdata19'},'new':{'name':'picket_new'}},'secrets':{'database':{'file':f.get('secret',os.path.dirname(os.environ['TEST_SECURITY_FIXTURE'])+'/secrets/database_url')}},'services':{'backup':{'volumes':f['binds']}}}
elif a[:2]==['volume','ls']: print('\\n'.join(f['volumes'])); sys.exit()
elif a[:2]==['volume','inspect']: out=[{'Driver':f.get('driver','local'),'Options':f['options'].get(a[2]),'Mountpoint':f['root']+'/volumes/'+a[2]+'/_data'}]
else: sys.exit(9)
print(json.dumps(out))
`;
    for (const name of ['docker', 'findmnt', 'lsblk']) await writeFile(join(bin, name), inspector, { mode: 0o755 });
    env = { ...process.env, PATH: bin + ':' + process.env.PATH, DOCKER_HOST: '', DOCKER_CONTEXT: '',
      TEST_SECURITY_FIXTURE: join(directory, 'fixture.json'), TEST_SECURITY_CALLS: join(directory, 'calls') };
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('secures existing secrets without rotating or changing runtime file modes, and checks current, retained and future volumes', async () => {
    const output = (await run()).stdout;
    expect((await stat(join(directory, 'secrets'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, '.env'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(directory, 'secrets', 'database_url'))).mode & 0o777).toBe(0o644);
    expect(await readFile(join(directory, 'secrets', 'database_url'), 'utf8')).toBe('synthetic-database-secret');
    for (const name of ['picket_pgdata19', 'picket_pgdata', 'picket_pgdata18_recovery', 'picket_new']) expect(output).toContain(`volume ${name}:`);
    expect(output).not.toContain('synthetic-');
    expect(output).not.toContain('deployment configuration');
    expect(await readFile(env.TEST_SECURITY_CALLS!, 'utf8')).not.toMatch(/volume (?:create|rm)|compose (?:up|down|run)|chmod|cryptsetup/);
    expect((await run()).stdout).toContain('security preflight passed');
  });

  it('recognizes encryption beneath LVM, but rejects a plaintext route beneath RAID', async () => {
    fixture.fs = 'ext4'; fixture.block = [{ type: 'lvm', children: [{ type: 'crypt' }] }];
    expect((await run()).stdout).toContain('security preflight passed');
    fixture.block = [{ type: 'raid1', children: [{ type: 'crypt' }, { type: 'disk' }] }];
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining('encryption not proven') });
  });

  it('refuses eCryptfs plaintext passthrough, including for previously created plaintext files', async () => {
    fixture.mountOptions='rw,ecryptfs_passthrough,ecryptfs_sig=synthetic-secret';
    await expect(run()).rejects.toMatchObject({stderr:expect.stringContaining('plaintext passthrough must be disabled')});
    fixture.mountOptions='rw,ecryptfs_passthrough=no';
    const output=await run();expect(output.stdout).toContain('security preflight passed');
    expect(output.stdout+output.stderr).not.toContain('synthetic-secret');
  });

  it('rejects an unencrypted nested mount on an existing historical volume despite an encrypted Docker root', async () => {
    fixture.mounts = [{ target: root + '/volumes/picket_pgdata/_data', source: '/dev/plain', fstype: 'ext4' }];
    fixture.block = [{ type: 'disk' }];
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining('volume picket_pgdata') });
  });

  it('checks a local bind volume source even while the volume is unmounted', async () => {
    const source = join(directory, 'unprotected'); await mkdir(source);
    fixture.options = { picket_pgdata19: { type: 'none', o: 'bind', device: source } };
    fixture.mounts = [{ target: source, source: '/dev/plain', fstype: 'ext4' }];
    fixture.block = [{ type: 'disk' }];
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining('bind source for picket_pgdata19') });
  });

  it('refuses ambiguous overmounts instead of trusting a hidden encrypted filesystem', async () => {
    fixture.mounts = [{target:root,source:'/dev/protected',fstype:'ecryptfs'},
      {target:root,source:'/dev/plain',fstype:'ext4'}];
    await expect(run()).rejects.toMatchObject({stderr:expect.stringContaining('ambiguous overmounted')});
  });

  it('checks only PICKET volumes while the host root, Docker root, config, secrets and other binds remain unencrypted', async () => {
    fixture.fs='ext4';fixture.block=[{type:'disk'}];
    fixture.mounts=[{target:root+'/volumes',source:'encrypted-volumes',fstype:'ecryptfs',options:'rw'}];
    fixture.binds=[{type:'bind',source:directory,read_only:false},{type:'bind',source:'/var/run/docker.sock',read_only:true}];
    const result=await run();expect(result.stdout).toContain('security preflight passed');
    expect(await readFile(env.TEST_SECURITY_CALLS!,'utf8')).not.toContain('lsblk');
  });

  it('fails closed for remote Docker, unknown storage drivers, and symlinked secret directories', async () => {
    fixture.endpoint = 'ssh://other-host';
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining('native Linux Docker host') });
    fixture.endpoint = 'unix:///var/run/docker.sock'; fixture.driver = 'nfs-plugin';
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining('unverified volume driver') });
    await rm(join(directory, 'secrets'), { recursive: true });
    await symlink(root, join(directory, 'secrets'));
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining('existing real directory') });
  });

  it('blocks rollout before any Docker mutation when encryption cannot be proven', async () => {
    await cp(resolve('deploy/rollout.sh'), join(directory, 'rollout.sh'));
    fixture.fs = 'ext4'; fixture.block = [{ type: 'disk' }];
    await writeFile(join(directory,'secrets','require_encrypted_volumes'),'');
    await writeFile(join(directory, 'fixture.json'), JSON.stringify(fixture));
    await expect(execute('sh', [join(directory, 'rollout.sh'), 'unused'], { env })).rejects.toThrow();
    expect(await readFile(env.TEST_SECURITY_CALLS!, 'utf8')).not.toMatch(/compose (?:pull|up|run)|rollout|login|build/);
  });

  it('leaves default self-hosted storage unchecked, with no Docker inspection and no new host filesystem requirements', async () => {
    fixture.fs='ext4';fixture.block=[{type:'disk'}];
    const result=await run(false);
    expect(result.stdout).toContain('enforcement is not enabled');
    await expect(readFile(env.TEST_SECURITY_CALLS!,'utf8')).rejects.toMatchObject({code:'ENOENT'});
    expect((await stat(join(directory,'.env'))).mode&0o777).toBe(0o644);
  });

  it('runs the default self-hosted rollout without Python or any encryption inspection', async () => {
    await cp(resolve('deploy/rollout.sh'),join(directory,'rollout.sh'));
    await writeFile(join(directory,'backup.sh'),'#!/bin/sh\nexit 0\n',{mode:0o755});
    await writeFile(join(bin,'python3'),'#!/bin/sh\nexit 99\n',{mode:0o755});
    await writeFile(join(bin,'docker'),[
      '#!/bin/sh','printf "%s\\n" "$*" >> "$TEST_SECURITY_CALLS"',
      'case "$*" in "compose config --services") printf "postgres\\n" ;; esac','exit 0','',
    ].join('\n'),{mode:0o755});
    await execute('sh',[join(directory,'rollout.sh'),'unused'],{env});
    expect(await readFile(env.TEST_SECURITY_CALLS!,'utf8')).toContain('compose pull picket picket-stats');
    expect(await readFile(env.TEST_SECURITY_CALLS!,'utf8')).not.toMatch(/findmnt|lsblk|cryptsetup|context inspect|info --format/);
  });
});
