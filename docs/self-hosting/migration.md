# Migrate to PICKET 2.0.0

This is the complete upgrade order for an existing installation, including the PostgreSQL 18 → 19 transition
and **optional** encryption of existing volumes. A normal application rollout does not perform those migrations.
New installations follow [Installation](./install); encryption remains an explicit operator choice.

Use the files from [release 2.0.0](https://github.com/NapoSky/picket/releases/tag/2.0.0), without mixing versions. This is a manual procedure: no workflow, GitHub account or fork is required. Run commands on your server from your existing `deploy/` directory, as its owner unless root is specified. Keep your existing Compose project name.

## 1. Record the current installation

On the server, as the deployment account:

```sh
docker compose ps
docker compose exec -T postgres psql -U postgres -d picket -c 'SHOW server_version;'
docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}'
docker inspect "$(docker compose ps -q picket)" --format '{{.Config.Image}}'
```

Record those results, the Compose project name, deployment UID/GID and current host configuration in the private
recovery record. Preserve `.env`, `secrets/`, generated encryption configuration and the previous deployment files.
Keep a recoverable off-host backup; a SQL backup excludes Stats history and cannot replace a full planned transfer.

If you configured automatic updates through CI, cron or another tool, pause that tool during the migration until functional checks pass. Otherwise, no additional action is needed.

## 2. Copy the complete 2.0.0 deployment files

From your server’s `deploy/` directory, download the public archive into a temporary directory, verify its SHA-256 checksum, then extract the scripts into the current directory:

```sh
(
  set -eu
  update_dir="$(mktemp -d)"
  for asset in picket-deploy-2.0.0.tar.gz SHA256SUMS; do
    curl --fail --location --output "$update_dir/$asset" "https://github.com/NapoSky/picket/releases/download/2.0.0/$asset"
  done
  (cd "$update_dir" && sha256sum --check --ignore-missing SHA256SUMS)
  tar -xzf "$update_dir/picket-deploy-2.0.0.tar.gz" --strip-components=1 --no-same-owner
)
```

`update_dir` is created by this command solely for the download. `--ignore-missing` verifies the downloaded archive without requiring other release attachments. The archive includes scripts, `backup/`, `postgres/`, monitoring and `volume-guard/`; it contains no `.env`, `secrets/` or generated encryption override. An image rollout does not update these host files.

Keep existing ownership. If correction is necessary, limit it to `deploy/` using your own account; the sibling LUKS file and `/etc/picket/<project>/` must remain root-owned. Do not change the PostgreSQL volume selection before its transfer. Still from this directory:

```sh
./init-secrets.sh
docker compose build backup
```

`init-secrets.sh` preserves existing credentials and recipients. Keep the private `age` identity recoverable;
its public recipient remains on the server. Do not run `docker compose up` against PostgreSQL 18 with the new 19 image.

## 3. Migrate PostgreSQL if necessary

| Actual database | Action |
| --- | --- |
| PostgreSQL 18, ordinary volume | Complete [PostgreSQL 18 → 19](./postgresql-upgrade), including real Stats checks |
| PostgreSQL 19, ordinary volume | Keep its actual name in `POSTGRES_DATA_VOLUME`; skip the major-version transfer |
| Already encrypted PostgreSQL 19 | Preserve `COMPOSE_FILE`, `compose.encrypted.yml` and the policy markers |
| Any other version/layout | Stop and establish its migration path before applying the 2.0.0 infrastructure |

The database guide uses a direct full transfer, not a standard SQL backup. Retire only the identified PostgreSQL 18
recovery containers and volumes after validation. Retained plaintext copies will block final encryption checks.
Do not roll PostgreSQL 19 data back into an 18 container.

## 4. Apply infrastructure, then the application

With PostgreSQL 19 verified, as the deployment account:

```sh
docker compose pull --ignore-buildable
docker compose build backup
if [ -f secrets/encrypted_volumes_active ]; then
  python3 ./security-check.py --require
  python3 ./encrypted-volumes.py refresh-guards
fi
docker compose up -d --wait --no-recreate postgres
docker compose up -d --wait --no-deps traefik
./rollout.sh ghcr.io/naposky/picket@sha256:5191b44e715f40c31c47e910317d58ca646995b7f2e0a66b4e394189dc667c5c
```

The command uses the exact public 2.0.0 image: `sha256:…` identifies its immutable contents.
For a custom image, replace the entire reference with your tested image. The rollout
takes a verified backup before SQL migrations, rolls both application services, and updates/restarts enabled
monitoring services. It preserves an existing PostgreSQL container. Database and proxy infrastructure changes
remain explicit maintenance operations; copying Compose files alone does not apply them.

## 5. Verify, then optionally encrypt

Check `docker compose ps`, **actual historical Stats**, a Discord command, monitoring targets and `./backup.sh daily`.
If adopting encryption, follow [Encrypted volumes](./encrypted-volumes) now, on this stable PostgreSQL 19 instance.
That guide covers preparation, cold copy, destination verification, source retirement and automatic unlock.
Existing encrypted installations do not repeat `init` or `migrate` for an application version update.

## 6. Resume your usual updates

If you paused your own automation, resume it after verification and any chosen encryption finalisation. A manual installation continues with `./rollout.sh <full-image-reference>`. Check the next rollout: verified backup, no unexpected SQL migration, healthy application services and no PostgreSQL recreation. An encrypted installation must pass its strict volume preflight.

## Rollback boundary

Before new writes, a retained PostgreSQL 18 source can be reopened using its original deployment configuration.
After writes on 19, it is stale and requires reconciliation. Likewise, after writes on encrypted storage, the old
ordinary volumes are stale. `finalize` removes those originals: afterward use a suitable backup or the active
encrypted storage, not a removed source. See [Disaster recovery](./disaster_recovery) for the separate recovery paths.
