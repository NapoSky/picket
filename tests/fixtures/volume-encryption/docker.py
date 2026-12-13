#!/usr/bin/env python3
"""Docker boundary fixture; PostgreSQL, crypto, mounts and rsync remain real."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

base = Path('/work')
deploy = base / 'deploy'
state_file = base / 'docker-state.json'
state = json.loads(state_file.read_text())
a = sys.argv[1:]
base_only=False
if a and a[0]=='compose':
    while len(a)>1 and a[1] in ('--file','--profile'):
        if a[1]=='--file':base_only=True
        a=['compose']+a[3:]
def failure(kind,error,trace):
    import traceback
    with Path('/work/last-docker-error').open('a') as log:
        log.write(''.join(traceback.format_exception(kind,error,trace)))
        log.write(str(getattr(error,'stdout',''))+'\n'+str(getattr(error,'stderr',''))+'\n')
        if Path('/tmp/pg.log').exists():log.write(Path('/tmp/pg.log').read_text()[-4000:]+'\n')
sys.excepthook=failure
with (base / 'docker-calls').open('a') as log:
    log.write(' '.join(a) + '\n')


def config():
    result = {'name': state['project'], 'volumes': {
        'pgdata': {'name': state['project'] + '_pgdata19'},
        'voice-buffer': {'name': state['project'] + '_voice-buffer'},
        'future': {'name': state['project'] + '_future'},
    },'services':{name:{'image':'postgres:19-alpine','restart':'unless-stopped'} for name in ['postgres','picket','picket-stats']}}
    command_file=Path('/work/base-command.json')
    if command_file.exists():result['services']['postgres']['command']=json.loads(command_file.read_text())
    if not base_only and 'COMPOSE_FILE=' in (deploy / '.env').read_text():
        result['volumes'].update(json.loads((deploy / 'compose.encrypted.yml').read_text())['volumes'])
    return result


def pg(*args):
    return subprocess.run(['su-exec', 'postgres', *args], check=True, text=True, capture_output=True)


def stop():
    if state.get('pg_running'):
        pg('pg_ctl', '-D', state['data'], '-m', 'fast', '-w', 'stop')
        state['pg_running'] = False
        state_file.write_text(json.dumps(state))
    if os.path.ismount('/work/bind-pgdata'):
        subprocess.run(['umount','/work/bind-pgdata'],check=True,capture_output=True)


def start():
    definition = config()['volumes']['pgdata']
    target = definition.get('driver_opts', {}).get('device', '/work/source/pgdata')
    data = '/work/bind-pgdata/19/docker'
    if state.get('pg_running') and state.get('data_source') == target:
        return
    stop()
    Path('/work/bind-pgdata').mkdir(exist_ok=True)
    subprocess.run(['mount','--bind',target,'/work/bind-pgdata'],check=True,capture_output=True)
    pg('pg_ctl', '-D', data, '-l', '/tmp/pg.log', '-o', "-h '' -k /tmp/socket", '-w', 'start')
    state['pg_running'] = True; state['data'] = data; state['data_source'] = target
    state_file.write_text(json.dumps(state))


if a[:3] == ['compose', 'config', '--format']:
    print(json.dumps(config()))
elif a==['compose','config','--services']:
    print('postgres\npicket\npicket-stats')
elif a==['compose','build','backup']:
    pass
elif a == ['compose', 'ps', '-q', 'picket']:
    print('fixture-bot')
elif a == ['compose', 'ps', '-q', 'postgres']:
    print('fixture-postgres')
elif a == ['compose', 'ps', '--services', '--status', 'running']:
    print('postgres\npicket\npicket-stats')
elif a[:2] == ['compose', 'stop']:
    if len(a) == 2 or 'postgres' in a[2:]: stop()
elif a[:2] in (['compose', 'up'], ['compose', 'start']):
    if 'postgres' in a:
        # A local bind volume is only registered when an existing device path is
        # present. Never create an empty mount-source directory on a locked boot.
        for definition in config()['volumes'].values():
            if definition['name'] not in state['volumes']:
                options=definition.get('driver_opts')
                path = options['device'] if options else '/work/source/future'
                if options and not Path(path).is_dir(): sys.exit(15)
                if not options:Path(path).mkdir(exist_ok=True)
                state['volumes'][definition['name']] = {'Driver': 'local', 'Options': options, 'Mountpoint': path}
        state_file.write_text(json.dumps(state))
        start()
elif a[:4] == ['compose', 'exec', '-T', 'postgres']:
    result = pg(*a[4:], '-h', '/tmp/socket')
    print(result.stdout, end='')
elif a[:2] == ['volume', 'ls']:
    print('\n'.join(state['volumes']))
elif a[:2] == ['volume', 'inspect']:
    print(json.dumps([state['volumes'][a[2]]]))
elif a[:2] == ['volume', 'create']:
    options={}
    for index,value in enumerate(a):
        if value=='--opt':
            key,entry=a[index+1].split('=',1);options[key]=entry
    state['volumes'].setdefault(a[-1],{'Driver':'local','Options':options,'Mountpoint':options['device']})
    state_file.write_text(json.dumps(state));print(a[-1])
elif a[:2] == ['volume', 'rm']:
    item = state['volumes'].pop(a[2])
    shutil.rmtree(item['Mountpoint'])
    state_file.write_text(json.dumps(state))
    print(a[2])
elif a[:2] == ['ps', '-aq']:
    name = a[-1].removeprefix('volume=')
    # Source containers belong to the same project and are replaced on switch.
    if 'COMPOSE_FILE=' not in (deploy / '.env').read_text() and name in state['volumes']:
        print('fixture-container')
elif a[:2]==['ps','-q']:
    if state.get('pg_running'):print('fixture-container')
elif a[:2] == ['inspect', '--format']:
    if 'Config.Image' in a[2]: print('ghcr.io/fixture/picket@sha256:' + 'a' * 64)
    elif a[2]=='{{.Image}}':print('sha256:postgres-fixture-image')
    else: print(state['project'])
elif a[:2]==['image','inspect']:
    if '--format' in a: print('sha256:postgres-fixture-image')
    else: print(json.dumps([{'Config':{'Entrypoint':['docker-entrypoint.sh'],'Cmd':['postgres']}}]))
elif a[:2]==['build','--tag']:
    pass
elif a[0]=='create':
    print('fixture-guard-extraction')
elif a[0]=='cp':
    shutil.copyfile('/usr/local/bin/picket-volume-guard',a[2])
elif a[0]=='rm':
    pass
elif a == ['context', 'inspect']:
    print(json.dumps([{'Endpoints': {'docker': {'Host': 'unix:///var/run/docker.sock'}}}]))
elif a[:2] == ['info', '--format']:
    print('/work/source')
else:
    print('unexpected fake docker operation', file=sys.stderr); sys.exit(9)
