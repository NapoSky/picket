import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { composeImages } from '@picket/testing';

const execute=promisify(execFile);
it('preserves PostgreSQL and pending files through PICKET-only regular-file volume encryption, retirement and a cold restart',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'picket-volume-encryption-'));
  const project='picketcrypt'+randomBytes(6).toString('hex');
  const name=project+'-test', volume=project+'-storage';
  const guardVolume=project+'-guard-data',guardContainer=project+'-guard-test',extractor=project+'-extractor';
  try{
    await mkdir(join(directory,'fixture'));
    await mkdir(join(directory,'build'));
    await cp(resolve('deploy/volume-guard/main.go'),join(directory,'build/main.go'));
    await cp(resolve('tests/fixtures/volume-encryption/Dockerfile'),join(directory,'build/Dockerfile'));
    for(const file of ['encrypted-volumes.py','security-check.py'])
      await cp(resolve('deploy',file),join(directory,'fixture',file));
    await cp(resolve('deploy/volume-guard'),join(directory,'fixture/volume-guard'),{recursive:true});
    for(const file of ['docker.py','scenario.sh'])
      await cp(resolve('tests/fixtures/volume-encryption',file),join(directory,'fixture',file));
    await execute('docker',['build','-t','picket-volume-encryption-test:local','--build-arg',`POSTGRES_IMAGE=${composeImages().postgres!}`,
      join(directory,'build')],{timeout:120_000,maxBuffer:2*1024*1024});
    await execute('docker',['volume','create',volume]);
    const result=await execute('docker',['run','--rm','--name',name,'--privileged','--network','none','--memory','2g',
      '--mount',`type=volume,source=${volume},target=/work`,
      '--mount',`type=bind,source=${join(directory,'fixture')},target=/fixture,readonly`,
      '--tmpfs','/run','--tmpfs','/tmp','-e',`FIXTURE_PROJECT=${project}`,
      '--entrypoint','sh','picket-volume-encryption-test:local','/fixture/scenario.sh'],
      {timeout:150_000,maxBuffer:1024*1024}).catch((error: {stdout?:string;stderr?:string})=>{
        throw new Error(`Isolated encryption fixture failed:\n${error.stdout??''}\n${error.stderr??''}`);
      });
    expect(result.stdout).toContain('cold restart: PASS');
    expect(result.stdout).toContain('full-storage reconstruction: PASS');
    const rawOverride=await execute('docker',['run','--rm','--network','none','--mount',`type=volume,source=${volume},target=/work,readonly`,
      '--entrypoint','cat','picket-volume-encryption-test:local','/work/deploy/compose.encrypted.yml']);
    const overridePath=join(directory,'compose.encrypted.yml');await writeFile(overridePath,rawOverride.stdout);
    const rendered=JSON.parse((await execute('docker',['compose','--file',resolve('deploy/compose.yml'),'--file',overridePath,
      '--env-file','/dev/null','--profile','*','config','--no-interpolate','--format','json'])).stdout) as {
        services:Record<string,{entrypoint:string[];volumes:{target:string;source:string;bind?:{create_host_path:boolean}}[]}>;
      };
    expect(rendered.services.postgres!.entrypoint).toEqual(['/picket-volume-guard','docker-entrypoint.sh']);
    expect(rendered.services.postgres!.volumes).toEqual(expect.arrayContaining([
      expect.objectContaining({target:'/var/lib/postgresql',source:'pgdata'}),
      expect.objectContaining({target:'/picket-volume-guard',bind:expect.objectContaining({create_host_path:false})}),
      expect.objectContaining({target:'/run/picket-encrypted-storage-ready',bind:expect.objectContaining({create_host_path:false})}),
    ]));
    // Exercise the guard through the real Docker daemon, including the worst
    // case where missing bind sources were automatically created as directories.
    await execute('docker',['create','--name',extractor,'picket-volume-encryption-test:local']);
    await execute('docker',['cp',`${extractor}:/usr/local/bin/picket-volume-guard`,join(directory,'guard')]);
    const data=join(directory,'fallback-data'),marker=join(directory,'fallback-marker');
    await mkdir(data);await mkdir(marker);
    await execute('docker',['volume','create','--driver','local','--opt','type=none','--opt','o=bind','--opt',`device=${data}`,guardVolume]);
    const guardArgs=['run','--rm','--name',guardContainer,'--network','none','--read-only','--cap-drop','ALL',
      '--security-opt','no-new-privileges',
      '--mount',`type=volume,source=${guardVolume},target=/data`,
      '--mount',`type=bind,source=${join(directory,'guard')},target=/picket-volume-guard,readonly`,
      '--mount',`type=bind,source=${marker},target=/run/picket-encrypted-storage-ready,readonly`,
      '-e',`PICKET_VOLUME_STORAGE_ID=${'a'.repeat(32)}`,'--entrypoint','/picket-volume-guard',composeImages().postgres!];
    await expect(execute('docker',[...guardArgs,'sh','-c','touch /data/process-started']))
      .rejects.toMatchObject({code:78,stderr:expect.stringContaining('application entrypoint blocked')});
    await expect(stat(join(data,'process-started'))).rejects.toMatchObject({code:'ENOENT'});
    await writeFile(join(marker,'storage-id'),'b'.repeat(32)+'\n',{mode:0o444});
    await expect(execute('docker',[...guardArgs,'sh','-c','touch /data/process-started']))
      .rejects.toMatchObject({code:78});
    await rm(join(marker,'storage-id'));await writeFile(join(marker,'storage-id'),'a'.repeat(32)+'\n',{mode:0o444});
    const successful=await execute('docker',[...guardArgs.slice(0,-1),'--user','65534:65534',guardArgs.at(-1)!,'sh','-c','exit 0']);
    expect(successful.stderr).toBe('');
  }finally{
    await execute('docker',['rm','-f',name]).catch(()=>undefined);
    for(const container of [guardContainer,extractor])await execute('docker',['rm','-f',container]).catch(()=>undefined);
    await execute('docker',['volume','rm',guardVolume]).catch(()=>undefined);
    await execute('docker',['volume','rm',volume]).catch(()=>undefined);
    await rm(directory,{recursive:true,force:true});
  }
},240_000);

it('rejects a real existing plaintext target and creates a missing target with verified Docker bind options', async () => {
  const directory=await mkdtemp(join(tmpdir(),'picket-target-volume-'));
  const project='pickettarget'+randomBytes(6).toString('hex'), name=project+'_enc_collision';
  try {
    await mkdir(join(directory,'collision'));
    const state=JSON.stringify({project,mount:directory,sources:[{logical:'collision'}]});
    const check='import json,runpy,sys; runpy.run_path(sys.argv[1])["target_volumes"](json.loads(sys.argv[2]),create=True)';
    await execute('docker',['volume','create',name]);
    await expect(execute('python3',['-c',check,resolve('deploy/encrypted-volumes.py'),state]))
      .rejects.toMatchObject({stderr:expect.stringContaining('unexpected driver/options')});
    expect(JSON.parse((await execute('docker',['volume','inspect',name])).stdout)[0].Options).toBeNull();
    await execute('docker',['volume','rm',name]);
    await execute('python3',['-c',check,resolve('deploy/encrypted-volumes.py'),state]);
    expect(JSON.parse((await execute('docker',['volume','inspect',name])).stdout)[0]).toMatchObject({
      Driver:'local',Options:{type:'none',o:'bind',device:join(directory,'collision')},
    });
  } finally {
    await execute('docker',['volume','rm',name]).catch(()=>undefined);
    await rm(directory,{recursive:true,force:true});
  }
},30_000);
