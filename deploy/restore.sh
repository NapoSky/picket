#!/bin/sh
# restore.sh verify|restore <backup-directory> <private-age-identity>
set -eu
mode="${1:-}"
case "$mode" in verify|restore) ;; *) echo 'usage: restore.sh verify|restore <backup-directory> <private-age-identity>' >&2; exit 2 ;; esac
[ "$#" = 3 ] || { echo 'Provide a backup directory and private age identity' >&2; exit 2; }
RESTORE_ARCHIVE_DIR="$(cd "$2" && pwd)"
identity_dir="$(dirname "$3")"
RESTORE_IDENTITY_FILE="$(cd "$identity_dir" && pwd)/$(basename "$3")"
[ -f "$RESTORE_IDENTITY_FILE" ] || { echo 'Private identity not found' >&2; exit 1; }
export RESTORE_ARCHIVE_DIR RESTORE_IDENTITY_FILE
cd "$(dirname "$0")"

if [ "$mode" = verify ]; then
  exec 9> .rollout.lock
  flock -sn 9 || { echo 'Another deployment or storage operation is running' >&2; exit 1; }
  restore_project="picket-restore-$$"
  restore_scratch=""
  encrypted_verify=0
  if [ -f secrets/encrypted_volumes_active ] && [ -z "${RESTORE_PGDATA_PARENT:-}" ]; then
    echo 'Encrypted instance: set RESTORE_PGDATA_PARENT to a writable directory on unlocked encrypted storage' >&2
    exit 1
  fi
  if [ -n "${RESTORE_PGDATA_PARENT:-}" ]; then
    RESTORE_PGDATA_PARENT="$(python3 - "$RESTORE_PGDATA_PARENT" <<'PY'
import os,runpy,sys
p=os.path.realpath(sys.argv[1],strict=True)
if not os.path.isdir(p):sys.exit('Restore parent must be an existing directory')
checks=runpy.run_path('security-check.py')
checks['require_local_docker']()
check=checks['StorageCheck']()
import contextlib
with contextlib.redirect_stdout(sys.stderr):check.check(p,'isolated restore data')
print(p)
PY
    )"
    restore_scratch="$(mktemp -d "$RESTORE_PGDATA_PARENT/picket-restore.XXXXXXXX")"
    RESTORE_PGDATA_DIR="$restore_scratch"
    export RESTORE_PGDATA_DIR
    encrypted_verify=1
  fi
  isolated_compose() {
    if [ "$encrypted_verify" = 1 ]; then
      docker compose -f restore.compose.yml -f restore.encrypted.compose.yml -p "$restore_project" "$@"
    else
      docker compose -f restore.compose.yml -p "$restore_project" "$@"
    fi
  }
  cleanup() {
    restore_exit=$?
    trap - EXIT
    isolated_compose down --volumes >/dev/null || exit 1
    if [ -n "$restore_scratch" ]; then
      docker run --rm --network none --user 0:0 --read-only --cap-drop ALL --cap-add DAC_OVERRIDE \
        --security-opt no-new-privileges:true \
        --mount "type=bind,source=$restore_scratch,target=/scratch" \
        --entrypoint sh picket-postgres-backup:19 -c 'find /scratch -mindepth 1 -delete' || exit 1
      rmdir "$restore_scratch" || exit 1
    fi
    exit "$restore_exit"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  docker compose build backup
  isolated_compose up -d --wait postgres
  isolated_compose run --rm -T restore
  # Record success within the isolated project, without touching production services.
  PICKET_BACKUP_UID="${PICKET_BACKUP_UID:-$(id -u)}" PICKET_BACKUP_GID="${PICKET_BACKUP_GID:-$(id -g)}" \
    isolated_compose run --rm -T record-verification
  echo 'Isolated restore verified; temporary database will be removed.'
else
  exec 9> .rollout.lock
  flock -n 9 || { echo 'Another deployment or restoration is running' >&2; exit 1; }
  if [ -f secrets/encrypted_volumes_active ]; then
    COMPOSE_FILE=compose.yml:compose.encrypted.yml
    export COMPOSE_FILE
    python3 ./security-check.py --require
  fi
  running="$(docker compose ps --status running --services)"
  for service in $running; do
    case "$service" in picket|picket-stats|backup)
      echo 'Stop picket, picket-stats and backup before restoring' >&2; exit 1 ;;
    esac
  done
  docker compose build backup
  docker compose up -d --wait --no-recreate postgres
  docker compose run --rm -T --no-deps restore
  echo 'Database restored. Review erasures since the snapshot, then deploy its compatible image.'
fi
