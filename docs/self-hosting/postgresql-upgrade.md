# PostgreSQL 18 to 19

This is the database stage of the [PICKET 2.0.0 migration](./migration). Return to that guide afterward for
the infrastructure rollout and optional volume encryption. These commands apply to ordinary PostgreSQL 18 volumes.

This is a maintenance operation for an existing installation. Changing the image tag does not migrate a PostgreSQL data directory. New installations can use PostgreSQL 19 directly.

The server, recovery stack and backup tools must use compatible versions. PICKET now builds its backup tools from PostgreSQL 19. Integration tests cover encrypted restores and a full 18-to-19 transfer, including statistics, ownership, forced RLS and rollback after an interrupted export.

**Do not use a standard backup as the source of a planned migration: it excludes Stats history.** A planned migration uses the direct transfer below to preserve history and its expiry dates. [Disaster recovery](./disaster_recovery) addresses a different need.

## Prepare before maintenance

1. Retain the current deployment files, application image digest and PostgreSQL 18 volume. Identify the actual volume with `docker inspect` before changing anything. If using a custom Compose project, set `COMPOSE_PROJECT_NAME` to that project name or explicitly set `POSTGRES_DATA_VOLUME` to its existing volume.
2. If you configured automatic updates, pause them for the maintenance window. Preserve a copy of the old deployment directory before rsync. Check free disk space for the retained volume, a fresh volume and the encrypted archive.
3. Keep the private `age` identity outside permanent services. Verify an existing backup with `./restore.sh verify <snapshot-directory> <private-identity>` as a disaster-recovery fallback; this does not verify Stats preservation.

## Migrate during maintenance

1. Copy the updated `deploy/` files with rsync while preserving `.env` and `secrets/`. Do not change `POSTGRES_DATA_VOLUME` or run `rollout.sh` yet. Build the new tools with `docker compose build backup`.
2. Identify and record the actual current volume:

   ```sh
   OLD_PG_VOLUME="$(docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}')"
   test -n "$OLD_PG_VOLUME"
   ```

3. Stop writers, take the fallback backup, then stop PostgreSQL 18:

   ```sh
   docker compose stop picket picket-stats backup
   ./backup.sh pre-migration
   docker compose stop postgres
   ```

4. Copy the stopped volume into a **fresh** transfer volume. Do not reuse an existing name. These commands preserve the original and start only its copy, without a network or published port:

   ```sh
   (
   set -eu
   if docker volume inspect picket_pgdata18_transfer >/dev/null 2>&1; then
     echo 'Transfer volume already exists: inspect it; do not reuse it.' >&2
     exit 1
   fi
   docker volume create picket_pgdata18_transfer
   docker run --rm --network none --read-only \
     --mount "type=volume,src=$OLD_PG_VOLUME,dst=/source,readonly" \
     --mount type=volume,src=picket_pgdata18_transfer,dst=/copy \
     --entrypoint sh postgres:19-alpine \
     -c 'test -f /source/18/docker/PG_VERSION && test -z "$(ls -A /copy)" && cp -a /source/. /copy/'
   docker run -d --name picket-pg18-transfer --network none \
     -e PGDATA=/var/lib/postgresql/18/docker \
     --mount type=volume,src=picket_pgdata18_transfer,dst=/var/lib/postgresql \
     postgres:18-alpine
   docker exec picket-pg18-transfer pg_isready -U postgres -d picket
   )
   ```

   Wait until `pg_isready` succeeds before proceeding. Stop if copying fails; never start the container against a partial copy.

5. Set `POSTGRES_DATA_VOLUME=picket_pgdata19` in `deploy/.env`, also choosing a **fresh** volume. Keep this setting after maintenance, then transfer the full database:

   ```sh
   docker compose up -d --wait postgres
   ./transfer-database.sh picket-pg18-transfer "$(docker compose ps -q postgres)"
   ```

   The helper refuses a non-empty target and active application connections. It streams the dump directly between containers without an archive file, compares counts of segments, events, users, channels and guilds, and rebuilds the dashboard. The transfer and verification share one transaction: an error rolls everything back. History timestamps remain unchanged and retention periods do not restart.

6. After `Full database transfer committed`, reapply the monitoring role and restart the existing application containers:

   ```sh
   docker compose exec -T postgres sh /opt/picket/monitoring-role.sh
   docker compose start picket picket-stats backup
   ```

7. Check PostgreSQL 19, row counts, **actual history in Stats**, Discord features, monitoring targets and a fresh encrypted backup. Keep automatic deployments paused until the remaining steps of the global migration are complete. Temporarily retain rollback volumes; remove the transfer container and copies after validation according to retention rules.

Standard backups still exclude Stats history and dashboard sessions. They support disaster recovery rather than transferring data from an available database during a planned migration.

After the real history check and a fresh successful backup, identify the retained transfer container's mounts.
Stop/remove only that container, then remove its transfer volume and the recorded original 18 volume if unused.
Docker refuses referenced volumes; do not force removal or use a global prune. Keep `picket_pgdata19`, which is
the active database at this stage. Retained plaintext 18 copies would block later encryption finalisation.

## Rollback

Before reopening writes, stop the new services and restore the old deployment files and original volume selection to restart PostgreSQL 18. Do not mount the PostgreSQL 19 data directory into PostgreSQL 18. After accepting new writes on 19, rollback needs a separate data reconciliation plan; the retained 18 volume does not contain those writes.

Local integration and smoke tests validate the software and synthetic data. They do not prove that the production archive, volume mapping or maintenance window has been checked.

Official references: [major-version upgrades](https://www.postgresql.org/support/versioning/#upgrading), [migration to PostgreSQL 19](https://www.postgresql.org/docs/19/release-19.html#RELEASE-19-MIGRATION), [Docker data directories](https://hub.docker.com/_/postgres).
