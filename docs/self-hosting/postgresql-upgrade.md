# PostgreSQL 18 to 19

This is a maintenance operation for an existing installation. Changing the image tag does not migrate a PostgreSQL data directory. New installations can use PostgreSQL 19 directly.

The server, recovery stack and backup tools must use compatible versions. PICKET now builds its backup tools from PostgreSQL 19; their `pg_dump` can also read a PostgreSQL 18 source. Integration tests exercise encrypted restores from both 18 and 19 into 19, including ownership, grants, forced RLS, purge functions and concurrent writes.

## Prepare before maintenance

1. Retain the current deployment files, application image digest and PostgreSQL 18 volume. Identify the actual volume with `docker inspect` before changing anything. If using a custom Compose project, set `COMPOSE_PROJECT_NAME` to that project name or explicitly set `POSTGRES_DATA_VOLUME` to its existing volume.
2. Pause automatic deployments for the maintenance window. Preserve a copy of the old deployment directory before rsync. Check free disk space for the retained volume, a fresh volume and the encrypted archive.
3. Keep the private `age` identity outside permanent services. Verify an existing backup with `./restore.sh verify <snapshot-directory> <private-identity>`.

## Migrate during maintenance

1. Copy the updated `deploy/` files with rsync while preserving `.env` and `secrets/`. Do not change `POSTGRES_DATA_VOLUME` or run `rollout.sh` yet. Build the new tools with `docker compose build backup`.
2. Stop `picket`, `picket-stats` and `backup`. Confirm that there are no other application writers. Leave PostgreSQL 18 running, then run `./backup.sh pre-migration`. This uses `--no-deps`: the version 19 tools back up the running version 18 database without recreating PostgreSQL from the new Compose file. Retain the archive and manifest and verify the checksum. Never remove the old volume.
3. Stop the PostgreSQL 18 service. Then set `POSTGRES_DATA_VOLUME=picket_pgdata19` in `deploy/.env`, choosing a new, unused volume name. Keep the old volume name and files in the recovery record. The setting must remain after maintenance.
4. Build the new backup image with `docker compose build backup`. Run `./restore.sh verify <final-snapshot-directory> <private-identity>` with the updated files: this tests the final archive against an isolated PostgreSQL 19 database.
5. Run `./restore.sh restore <final-snapshot-directory> <private-identity>`. This initializes the new PostgreSQL 19 volume and restores into an empty database. The helper verifies ownership, purge functions and tenant isolation and refuses a non-empty target.
6. Reapply the monitoring role with `docker compose exec -T postgres sh /opt/picket/monitoring-role.sh`. Check the expected server data, settings and row counts. Confirm the application role is neither superuser nor `BYPASSRLS`.
7. Resume with `./rollout.sh <compatible-application-digest>`. Check readiness, the dashboard, Discord features, monitoring targets and a new encrypted backup before re-enabling automatic deployments.

Standard backups intentionally exclude voice statistics and dashboard sessions. Those histories start fresh after this restore, as described in the privacy policy. Perform the migration with that behavior understood; never introduce a separate unencrypted full dump to bypass the retention policy.

## Rollback

Before reopening writes, stop the new services and restore the old deployment files and original volume selection to restart PostgreSQL 18. Do not mount the PostgreSQL 19 data directory into PostgreSQL 18. After accepting new writes on 19, rollback needs a separate data reconciliation plan; the retained 18 volume does not contain those writes.

Local integration and smoke tests validate the software and synthetic data. They do not prove that the production archive, volume mapping or maintenance window has been checked.

Official references: [major-version upgrades](https://www.postgresql.org/support/versioning/#upgrading), [migration to PostgreSQL 19](https://www.postgresql.org/docs/19/release-19.html#RELEASE-19-MIGRATION), [Docker data directories](https://hub.docker.com/_/postgres).
