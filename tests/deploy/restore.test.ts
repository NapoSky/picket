import {execFile} from 'node:child_process';
import {cp,mkdtemp,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';

const execute=promisify(execFile);
describe('restore wrapper storage boundaries',()=>{
  let directory:string,deploy:string,parent:string,env:NodeJS.ProcessEnv;
  const calls=async()=>readFile(join(directory,'calls'),'utf8');
  const run=(mode='verify')=>execute('sh',[join(deploy,'restore.sh'),mode,join(directory,'archive'),join(directory,'identity')],{env});
  beforeEach(async()=>{
    directory=await mkdtemp(join(tmpdir(),'picket-restore-wrapper-'));
    deploy=join(directory,'deploy');parent=join(directory,'encrypted');const bin=join(directory,'bin');
    await Promise.all([mkdir(deploy),mkdir(parent),mkdir(bin),mkdir(join(directory,'archive'))]);
    await mkdir(join(deploy,'secrets'));
    for(const file of ['restore.sh','restore.compose.yml','restore.encrypted.compose.yml'])await cp(resolve('deploy',file),join(deploy,file));
    await writeFile(join(directory,'identity'),'synthetic-private-identity-never-print');
    await writeFile(join(directory,'calls'),'');
    await writeFile(join(deploy,'security-check.py'),[
      'import os,sys','class StorageCheck:',
      '  def check(self,path,label):',
      '    if os.environ.get("FAIL_STORAGE"): raise RuntimeError("unencrypted restore parent")',
      'def require_local_docker():',
      '  if os.environ.get("FAIL_REMOTE"): raise RuntimeError("remote Docker refused")',
      'if __name__=="__main__":',
      '  if os.environ.get("FAIL_STORAGE"):sys.exit("storage preflight refused")',
      '  print("strict storage checked")','',
    ].join('\n'));
    await writeFile(join(bin,'docker'),[
      '#!/bin/sh','printf "%s\\n" "$*" >> "$TEST_CALLS"',
      'printf "%s:%s\\n" "${PICKET_BACKUP_UID:-}" "${PICKET_BACKUP_GID:-}" >> "$TEST_IDENTITIES"',
      'case "$*" in',
      '  "compose ps --status running --services") printf "%s" "${TEST_RUNNING:-}" ;;',
      '  *" up -d --wait postgres") if [ -n "${RESTORE_PGDATA_DIR:-}" ]; then printf data > "$RESTORE_PGDATA_DIR/test-data"; fi ;;',
      '  *" run --rm -T restore") [ "${FAIL_RESTORE:-0}" = 0 ] ;;',
      '  "run "*) [ "${FAIL_CLEANUP:-0}" = 0 ] || exit 1; rm -f "$RESTORE_PGDATA_DIR/test-data" ;;',
      'esac','',
    ].join('\n'),{mode:0o755});
    env={...process.env,PATH:bin+':'+process.env.PATH,RESTORE_PGDATA_PARENT:'',
      TEST_CALLS:join(directory,'calls'),TEST_IDENTITIES:join(directory,'identities')};
  });
  afterEach(async()=>{await rm(directory,{recursive:true,force:true});});
  it('keeps default verification isolated and removes only its disposable Compose project',async()=>{
    const result=await run();expect(result.stdout).toContain('Isolated restore verified');
    const log=await calls();expect(log).toMatch(/compose -f restore.compose.yml -p picket-restore-\d+ up/);
    expect(log).toMatch(/down --volumes/);expect(log).not.toContain('restore.encrypted.compose.yml');
    expect(log).not.toMatch(/picket-stats|rollout/);expect(result.stdout+result.stderr+log).not.toContain('synthetic-private');
  });
  it('refuses encrypted-instance verification without an encrypted temporary parent before Docker work',async()=>{
    await writeFile(join(deploy,'secrets/encrypted_volumes_active'),'');
    await expect(run()).rejects.toMatchObject({stderr:expect.stringContaining('RESTORE_PGDATA_PARENT')});
    expect(await calls()).toBe('');
  });
  it('rejects a plaintext temporary parent before Docker work',async()=>{
    env.RESTORE_PGDATA_PARENT=parent;env.FAIL_STORAGE='1';
    await expect(run()).rejects.toMatchObject({stderr:expect.stringContaining('unencrypted restore parent')});
    expect(await calls()).toBe('');expect(await readdir(parent)).toEqual([]);
  });
  it('refuses remote Docker before trusting a locally encrypted path',async()=>{
    env.RESTORE_PGDATA_PARENT=parent;env.FAIL_REMOTE='1';
    await expect(run()).rejects.toMatchObject({stderr:expect.stringContaining('remote Docker refused')});
    expect(await calls()).toBe('');expect(await readdir(parent)).toEqual([]);
  });
  it.each([false,true])('uses a unique encrypted bind and removes its data after restore failure=%s',async(failure)=>{
    await writeFile(join(deploy,'secrets/encrypted_volumes_active'),'');
    env.RESTORE_PGDATA_PARENT=parent;env.FAIL_RESTORE=failure?'1':'0';
    env.PICKET_BACKUP_UID='12345';env.PICKET_BACKUP_GID='23456';
    if(failure)await expect(run()).rejects.toThrow();else await run();
    const log=await calls();expect(log).toContain('-f restore.encrypted.compose.yml');
    expect(log.indexOf('down --volumes')).toBeLessThan(log.indexOf('run --rm --network none'));
    expect(await readdir(parent)).toEqual([]);
    if(!failure)expect(await readFile(env.TEST_IDENTITIES!,'utf8')).toContain('12345:23456');
  });
  it('reports cleanup failure instead of claiming a clean successful exercise',async()=>{
    env.RESTORE_PGDATA_PARENT=parent;env.FAIL_CLEANUP='1';
    await expect(run()).rejects.toThrow();expect((await readdir(parent)).length).toBe(1);
  });
  it('does not start an exercise during an exclusive deployment or storage operation',async()=>{
    const blocker=execFile('flock',[join(deploy,'.rollout.lock'),'sh','-c','echo locked; read release']);
    await new Promise<void>(ready=>blocker.stdout!.once('data',()=>ready()));
    try {await expect(run()).rejects.toMatchObject({stderr:expect.stringContaining('operation is running')});expect(await calls()).toBe('');}
    finally {blocker.stdin!.end('release\n');}
  });
  it('checks encrypted production storage before restoring and never reconciles database dependencies',async()=>{
    await writeFile(join(deploy,'secrets/encrypted_volumes_active'),'');
    env.FAIL_STORAGE='1';await expect(run('restore')).rejects.toThrow();expect(await calls()).toBe('');
    delete env.FAIL_STORAGE;await run('restore');
    expect(await calls()).toContain('compose up -d --wait --no-recreate postgres');
    expect(await calls()).toContain('compose run --rm -T --no-deps restore');
  });
});
