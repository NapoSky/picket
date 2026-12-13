#!/bin/sh
# Zero-downtime update. Requires the docker-rollout plugin
# (https://github.com/wowu/docker-rollout), with `.env` and `secrets/` in place. Traefik is part of the stack.
#
# Order: PICKET volume checks (opt-in) -> verified backup -> compatible migrations -> rolling replica update
# -> command registration (only if the command definitions changed).
set -eu
umask 077
cd "$(dirname "$0")"

PICKET_IMAGE="${1:?usage: rollout.sh <image-reference>}"
export PICKET_IMAGE

# Supply the deployment user's identity to Compose at runtime, without editing .env.
PICKET_BACKUP_UID="$(id -u)"
PICKET_BACKUP_GID="$(id -g)"
export PICKET_BACKUP_UID PICKET_BACKUP_GID

# Serialise the whole deployment, including manual calls (not just the migrator).
exec 9> .rollout.lock
if ! flock -n 9; then
  echo 'another PICKET deployment is already running' >&2
  exit 1
fi

# Keep self-hosted defaults: only the instance that explicitly enables volume
# encryption enforcement needs Python and the Linux storage inspection tools.
# No disk, partition, Docker data-root or host logging configuration is changed.
if [ ! -d secrets ] || [ -L secrets ]; then
  echo 'expected a real secrets directory; run init-secrets.sh first' >&2
  exit 1
fi
chmod 700 secrets
if [ -f secrets/encrypted_volumes_active ]; then
  if [ ! -f compose.encrypted.yml ]; then
    echo 'encrypted volume configuration is missing; existing services left running' >&2
    exit 1
  fi
  COMPOSE_FILE=compose.yml:compose.encrypted.yml
  export COMPOSE_FILE
fi
if [ -e secrets/require_encrypted_volumes ]; then
  python3 ./security-check.py --require
fi

docker compose pull picket picket-stats
docker compose build backup
if [ -f secrets/encrypted_volumes_active ]; then
  # Saved image defaults must not shadow later Compose command or image updates.
  python3 ./encrypted-volumes.py refresh-guards
fi
# Application releases may start missing infrastructure, but must never recreate
# an existing database or proxy from a changed Compose configuration.
# Infrastructure changes are applied explicitly during their maintenance window.
docker compose up -d --wait --no-recreate postgres traefik
docker compose exec -T postgres sh /opt/picket/monitoring-role.sh
# Before migration, the snapshot belongs to the image currently serving requests.
# On a first install there is no previous image; use the initial deployment image.
BACKUP_SOURCE_IMAGE="$(docker compose exec -T picket node -p 'process.env.PICKET_VERSION || "unknown"' 2>/dev/null || true)"
if [ -z "$BACKUP_SOURCE_IMAGE" ] || [ "$BACKUP_SOURCE_IMAGE" = unknown ]; then BACKUP_SOURCE_IMAGE="$PICKET_IMAGE"; fi
export BACKUP_SOURCE_IMAGE
./backup.sh pre-migration
unset BACKUP_SOURCE_IMAGE
docker compose run --rm --no-deps migrate
rollout_service() {
  if [ -f secrets/encrypted_volumes_active ]; then
    docker rollout -f compose.yml -f compose.encrypted.yml "$1"
  else
    docker rollout -f compose.yml "$1"
  fi
}
rollout_service picket
rollout_service picket-stats
docker compose up -d --no-deps backup
# Mounted configuration files do not change Compose's service hash. Reload the
# running monitoring services so copied dashboards, alerts and collectors take effect.
monitoring_services=""
for service in $(docker compose config --services); do
  case "$service" in grafana|prometheus|loki|alloy|operations-exporter|node-exporter|postgres-exporter)
    monitoring_services="$monitoring_services $service" ;;
  esac
done
if [ -n "$monitoring_services" ]; then
  docker compose up -d --no-deps $monitoring_services
  docker compose restart $monitoring_services
fi
docker compose run --rm --no-deps deploy-commands
