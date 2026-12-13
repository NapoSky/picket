#!/bin/sh
# Runs exclusively inside the disposable privileged test container.
set -eu
export PATH="/work/bin:$PATH"
mkdir -p /work/bin /work/deploy/secrets /work/source/pgdata/19/docker /work/source/voice-buffer /tmp/socket /etc/systemd/system
cp /fixture/encrypted-volumes.py /fixture/security-check.py /work/deploy/
cp -R /fixture/volume-guard /work/deploy/volume-guard
cp /fixture/docker.py /work/bin/docker
chmod 755 /work/bin/docker
cat > /work/bin/systemctl <<'PY'
#!/usr/bin/env python3
import subprocess,sys
if sys.argv[1]=='start':
    subprocess.run(['/usr/bin/python3','/work/deploy/encrypted-volumes.py','unlock'],check=True)
    subprocess.run(['/usr/bin/python3','/work/deploy/encrypted-volumes.py','resume'],check=True)
PY
chmod 755 /work/bin/systemctl
printf '#!/bin/sh\nexit 0\n' > /work/deploy/backup.sh
printf 'PICKET_IMAGE=ghcr.io/fixture/picket:unused\n' > /work/deploy/.env
chown postgres:postgres /work/deploy/.env
chmod 600 /work/deploy/.env
chown postgres:postgres /work/deploy /work/deploy/secrets
chown -R postgres:postgres /work/source /tmp/socket
su-exec postgres initdb -D /work/source/pgdata/19/docker -A trust > /tmp/init.log
su-exec postgres pg_ctl -D /work/source/pgdata/19/docker -l /tmp/pg.log -o "-h '' -k /tmp/socket" -w start > /tmp/start.log
su-exec postgres createdb -h /tmp/socket picket
python3 - <<'PY'
import json,os,subprocess
from pathlib import Path
p=os.environ['FIXTURE_PROJECT']
tables=['stats_voice_segments','stats_voice_events','stats_users','stats_channels','stats_voice_presence','stats_privacy','stats_settings','guild_settings','schema_migrations']
for table in tables:
    sql=f"CREATE TABLE {table}(id int PRIMARY KEY,payload text); INSERT INTO {table} SELECT n,'private-voice-history-fixture-'||n FROM generate_series(1,31195) n;"
    subprocess.run(['su-exec','postgres','psql','-h','/tmp/socket','-d','picket','-v','ON_ERROR_STOP=1','-c',sql],check=True,capture_output=True)
Path('/work/source/voice-buffer/private-pending-event').write_text('private-voice-history-fixture-NEVER-PLAINTEXT-IN-CIPHERFILE')
state={'project':p,'pg_running':True,'data':'/work/source/pgdata/19/docker','volumes':{
    p+'_pgdata19':{'Driver':'local','Options':None,'Mountpoint':'/work/source/pgdata'},
    p+'_voice-buffer':{'Driver':'local','Options':None,'Mountpoint':'/work/source/voice-buffer'}}}
Path('/work/docker-state.json').write_text(json.dumps(state))
PY
cleanup() {
  if [ -f /work/last-docker-error ]; then cat /work/last-docker-error; fi
  python3 /work/deploy/encrypted-volumes.py close >/tmp/close.log 2>&1 || true
}
trap cleanup EXIT INT TERM
cd /work/deploy
(umask 077; python3 encrypted-volumes.py init --size-gib 1)
python3 encrypted-volumes.py migrate
test "$(stat -c '%u:%a' .env)" = "$(id -u postgres):600"
printf '["postgres","-c","log_min_messages=warning"]\n' > /work/base-command.json
chmod 666 /work/docker-calls
# Normal rollout holds fd 9; refresh must share that lock rather than deadlock.
su-exec postgres sh -c 'exec 9>.rollout.lock; flock -n 9; python3 encrypted-volumes.py refresh-guards'
su-exec postgres python3 encrypted-volumes.py refresh-guards
python3 - <<'PY'
import json
from pathlib import Path
override=json.loads(Path('/work/deploy/compose.encrypted.yml').read_text())
assert override['services']['postgres']['command']==['postgres','-c','log_min_messages=warning']
assert override['services']['postgres']['entrypoint'].count('/picket-volume-guard')==1
PY
test "$(su-exec postgres psql -h /tmp/socket -d picket -Atc 'SELECT count(*) FROM stats_voice_segments')" = 31195
su-exec postgres psql -h /tmp/socket -d picket -v ON_ERROR_STOP=1 -c "INSERT INTO stats_voice_segments VALUES(40000,'new-write-after-encrypted-switch')" >/tmp/new-write.log
python3 encrypted-volumes.py close
python3 - <<'PY'
import os
from pathlib import Path
p=os.environ['FIXTURE_PROJECT']
needle=b'private-voice-history-fixture-NEVER-PLAINTEXT-IN-CIPHERFILE'
with Path('/work/encrypted-volumes/'+p+'.luks').open('rb') as stream:
    carry=b''
    while True:
        chunk=stream.read(8*1024*1024)
        if not chunk: break
        data=carry+chunk
        assert needle not in data
        carry=data[-len(needle):]
key=Path('/etc/picket/'+p+'/volume.key')
assert key.stat().st_mode & 0o777 == 0o600
PY
# A locked storage path must not be accepted as a fresh empty database.
mkdir -p "/run/picket-volumes/$FIXTURE_PROJECT/pgdata"
touch "/run/picket-volumes/$FIXTURE_PROJECT/pgdata/unexpected-data"
if python3 encrypted-volumes.py unlock > /tmp/locked.log 2>&1; then
  echo 'incorrectly accepted an unmounted plaintext fallback' >&2; exit 1
fi
rm "/run/picket-volumes/$FIXTURE_PROJECT/pgdata/unexpected-data"
python3 encrypted-volumes.py resume
test "$(su-exec postgres psql -h /tmp/socket -d picket -Atc 'SELECT count(*) FROM stats_voice_segments')" = 31196
python3 encrypted-volumes.py finalize
test ! -d /work/source/pgdata
test ! -d /work/source/voice-buffer
test -f secrets/require_encrypted_volumes
python3 security-check.py
chmod 666 /work/docker-calls
su-exec postgres python3 security-check.py --require
python3 encrypted-volumes.py close
python3 - <<'PY'
import json
from pathlib import Path
p=Path('/work/docker-state.json');s=json.loads(p.read_text());s['volumes']={};p.write_text(json.dumps(s))
PY
# Rebuild missing Docker resources against the same full encrypted data copy.
recovery_image="ghcr.io/fixture/picket@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
python3 encrypted-volumes.py recover --image "$recovery_image"
test "$(su-exec postgres psql -h /tmp/socket -d picket -Atc 'SELECT count(*) FROM stats_voice_segments')" = 31196
echo 'full-storage reconstruction: PASS'
python3 - <<'PY'
import runpy
from pathlib import Path
ns=runpy.run_path('/work/deploy/encrypted-volumes.py')
try: ns['assert_regular'](Path('/dev/null'))
except ns['VolumeError']: pass
else: raise AssertionError('device was accepted as storage file')
PY
if python3 encrypted-volumes.py init --size-gib 1 > /tmp/reinit.log 2>&1; then
  echo 'reinitialization was incorrectly accepted' >&2; exit 1
fi
echo 'PICKET encrypted-volume migration, exact SQL fingerprints, disk replay file, locked fallback, source retirement and cold restart: PASS'
