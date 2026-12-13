#!/bin/sh
# All dump, encryption and retention tools run inside the backup container.
set -eu
cd "$(dirname "$0")"

# Root volume maintenance supplies the deployment owner's identity explicitly.
# Other calls use the caller's identity, taking precedence over .env defaults.
PICKET_BACKUP_UID="${PICKET_BACKUP_UID:-$(id -u)}"
PICKET_BACKUP_GID="${PICKET_BACKUP_GID:-$(id -g)}"
export PICKET_BACKUP_UID PICKET_BACKUP_GID

# Manual backups also record the serving digest, rather than a stale .env tag.
case "${1:-daily}" in daily|pre-migration)
  if [ -z "${BACKUP_SOURCE_IMAGE:-}" ]; then
    backup_image="$(docker compose exec -T picket node -p 'process.env.PICKET_VERSION || "unknown"' 2>/dev/null || true)"
    if printf '%s' "$backup_image" | grep -Eq '^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$'; then
      BACKUP_SOURCE_IMAGE="$backup_image"
      export BACKUP_SOURCE_IMAGE
    fi
  fi
esac

case "${1:-daily}" in
  start) docker compose up -d --no-deps backup ;;
  # Never reconcile the database from a backup command, including after rsync
  # has changed its image or volume configuration. PostgreSQL must already run.
  *) docker compose run --rm -T --no-deps backup "${1:-daily}" ;;
esac
