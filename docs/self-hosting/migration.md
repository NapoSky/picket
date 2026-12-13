# Migrate to PICKET 2.0.0

This is the complete upgrade order for an existing installation, including the PostgreSQL 18 → 19 transition
and **optional** encryption of existing volumes. A normal application rollout does not perform those migrations.
New installations follow [Installation](./install); encryption remains an explicit operator choice.

Use the [2.0.0 release](https://github.com/NapoSky/picket/releases/tag/2.0.0) and its deployment files, not a mixture
of files from different versions. Its `image-reference.txt` identifies the tested immutable application image.
Examples use project `picket`, account `picket-deploy` and `/opt/picket/deploy`; adapt them consistently for a fork.

## 1. Record the current installation and pause Deploy

On the server, as the deployment account:

```sh
cd /opt/picket/deploy
docker compose ps
docker compose exec -T postgres psql -U postgres -d picket -c 'SHOW server_version;'
docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}'
docker inspect "$(docker compose ps -q picket)" --format '{{.Config.Image}}'
```

Record those results, the Compose project name, deployment UID/GID and current host configuration in the private
recovery record. Preserve `.env`, `secrets/`, generated encryption configuration and the previous deployment files.
Keep a recoverable off-host backup; a SQL backup excludes Stats history and cannot replace a full planned transfer.

Pause the GitHub Deploy workflow in Actions before copying or changing infrastructure. With GitHub CLI, from
your administration workstation:

```sh
gh workflow disable deploy.yml --repo NapoSky/picket
```

For a fork, use its repository. Keep automatic deployment paused until the functional checks below succeed.

## 2. Copy the complete 2.0.0 deployment files

On your workstation, download the release assets into an empty working directory:

```sh
mkdir picket-2.0.0
cd picket-2.0.0
for asset in picket-deploy-2.0.0.tar.gz image-reference.txt SHA256SUMS; do
  curl --fail --location --output "$asset" "https://github.com/NapoSky/picket/releases/download/2.0.0/$asset"
done
sha256sum --check SHA256SUMS
tar -xzf picket-deploy-2.0.0.tar.gz
rsync -av --exclude='.env' --exclude='secrets/' --exclude='compose.encrypted.yml' --exclude='.rollout.lock' \
  deploy/ picket-deploy@picket-server:/opt/picket/deploy/
```

This includes `backup/`, `postgres/`, monitoring configuration and `volume-guard/`; an image rollout alone does not
update host scripts. Use your actual SSH host. If root corrects ownership afterward, restrict it to `deploy/`:

```sh
chown -R picket-deploy:picket-deploy /opt/picket/deploy
```

The sibling LUKS file and `/etc/picket/<project>/` remain root-owned. Do not copy a local `.env` over production,
remove generated encryption files, or change the PostgreSQL volume selection before the database transfer.

Back on the server, as the deployment account:

```sh
cd /opt/picket/deploy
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
./rollout.sh ghcr.io/naposky/picket@sha256:REPLACE_WITH_THE_RELEASE_DIGEST
```

Use the full reference from `image-reference.txt` for the last command, or your fork's tested image. The rollout
takes a verified backup before SQL migrations, rolls both application services, and updates/restarts enabled
monitoring services. It preserves an existing PostgreSQL container. Database and proxy infrastructure changes
remain explicit maintenance operations; copying Compose files alone does not apply them.

## 5. Verify, then optionally encrypt

Check `docker compose ps`, **actual historical Stats**, a Discord command, monitoring targets and `./backup.sh daily`.
If adopting encryption, follow [Encrypted volumes](./encrypted-volumes) now, on this stable PostgreSQL 19 instance.
That guide covers preparation, cold copy, destination verification, source retirement and automatic unlock.
Existing encrypted installations do not repeat `init` or `migrate` for an application version update.

## 6. Resume automatic deployment

When checks and any chosen encryption finalisation have succeeded, on the administration workstation:

```sh
gh workflow enable deploy.yml --repo NapoSky/picket
```

Validate the next normal Deploy: backup verified, no unexpected SQL migration, both application replicas healthy,
and no PostgreSQL recreation. An encrypted instance must pass its strict volume preflight before deployment.

## Rollback boundary

Before new writes, a retained PostgreSQL 18 source can be reopened using its original deployment configuration.
After writes on 19, it is stale and requires reconciliation. Likewise, after writes on encrypted storage, the old
ordinary volumes are stale. `finalize` removes those originals: afterward use a suitable backup or the active
encrypted storage, not a removed source. See [Disaster recovery](./disaster_recovery) for the separate recovery paths.
