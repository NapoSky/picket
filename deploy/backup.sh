#!/bin/sh
# All dump, encryption and retention tools run inside the backup container.
set -eu
cd "$(dirname "$0")"

# Root volume maintenance supplies the deployment owner's identity explicitly.
# Other calls use the caller's identity, taking precedence over .env defaults.
PICKET_BACKUP_UID="${PICKET_BACKUP_UID:-$(id -u)}"
PICKET_BACKUP_GID="${PICKET_BACKUP_GID:-$(id -g)}"
export PICKET_BACKUP_UID PICKET_BACKUP_GID

case "${1:-daily}" in
  start) docker compose up -d --no-deps backup ;;
  # Never reconcile the database from a backup command, including after rsync
  # has changed its image or volume configuration. PostgreSQL must already run.
  *) docker compose run --rm -T --no-deps backup "${1:-daily}" ;;
esac
