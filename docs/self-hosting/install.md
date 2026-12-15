# Installation

Existing PostgreSQL 18 installations must follow the [PostgreSQL 19 migration procedure](./postgresql-upgrade) before using the updated Compose files with their database.

::: warning License
PICKET is licensed under the [PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0).
Running it for your own community, regiment or association is allowed; selling it, or offering it as a paid service, is
not. This is a source-available license, not an OSI-approved open source one. Foxhole and its content belong to Siege
Camp and are not covered by this license; PICKET is not affiliated with Siege Camp. See the `LICENSE` and `NOTICE` files.
:::

PICKET runs as a single container image in several identical replicas, backed by PostgreSQL. The `deploy/` directory
contains everything needed for a Docker Compose host, Traefik included.

This guide runs your own Discord application on your own host, using the public PICKET image. No GitHub account,
fork or GitHub Actions configuration is required. Choose your deployment directory and the Linux account that owns
it; use that account for the commands below. Volume encryption is optional and requires separate root operations.

## Requirements

- A Linux host with Docker, Docker Compose v2 and [BuildKit](https://docs.docker.com/build/buildkit/) enabled to build
  the backup image. If needed, run `export DOCKER_BUILDKIT=1` in the deployment shell; the Buildx plugin must be
  installed (`docker buildx version`).
- The [docker-rollout](https://github.com/wowu/docker-rollout) plugin, used for zero-downtime updates.
- `flock` on the host (provided by `util-linux`), to prevent simultaneous deployments.
- A domain whose DNS is managed by Cloudflare, and a Cloudflare API token limited to that zone (**Zone → DNS → Edit**).
  The stack includes its own Traefik: it listens on port 443 only and gets its certificates through the DNS challenge, so
  port 80 stays closed. Port 443 must be free on the host.
- A host name for the endpoint, proxied by Cloudflare, with SSL/TLS mode **Full (strict)**.

## 1. Create the Discord application

In the [Developer Portal](https://discord.com/developers/applications), create an application and note its
**Application ID** and **Public Key**. Create the bot and copy its token. **Enable Server Members Intent** for precise voice-role filtering. Leave **Presence Intent** and **Message Content Intent** disabled. The code requests `GUILDS`, `GUILD_MEMBERS` and `GUILD_VOICE_STATES` (mask 131). No voice connection or audio permission is required. See [Discord intents](https://docs.discord.com/developers/events/gateway#gateway-intents).

## 2. Prepare the host

Download **Source code (tar.gz)** from [release 2.0.0](https://github.com/NapoSky/picket/releases/tag/2.0.0),
extract it and copy its entire `deploy/` directory to your chosen server location, including `backup/`.
Then change into that directory. In the `.env` copied below, set `PICKET_IMAGE` to the full public reference in
[First start](#_4-first-start), replacing the `OWNER` example; fill in your own domain and Discord identifiers.

```sh
./init-secrets.sh                 # prepares PostgreSQL secrets and backup keys
read -rsp 'Bot token: ' TOKEN && printf '%s' "$TOKEN" > secrets/discord_bot_token; unset TOKEN   # keeps it out of the shell history
read -rsp 'Cloudflare token: ' TOKEN && printf '%s' "$TOKEN" > secrets/cloudflare_dns_token; unset TOKEN
cp .env.example .env              # then edit it: image, host name, Discord identifiers
```

The `secrets/` directory is never committed. Required runtime secrets reach the containers as files (`*_FILE`
variables), not as environment variables. The private backup identity is not mounted into any service.

The script also creates the empty `secrets/discord_client_secret` placeholder. To enable the stats dashboard,
paste the OAuth2 client secret of the **same Discord application** into it and set `DASHBOARD_HOST` in this `.env`;
see [Voice statistics configuration](./configuration#voice-statistics-and-dashboard). Keep the file empty if the
dashboard is disabled. Neither the bot token nor the OAuth credential is generated locally; obtain both from Discord.

## 3. Prepare backups

Backup tools run in their own container, built from `backup/Dockerfile` with PostgreSQL 19, `pg_dump` and `age`.
You do not need to install these tools on the server. Set up encryption **before the first deployment**: a missing
or failed backup blocks migrations.

`init-secrets.sh` also prepares the encryption keys, with no separate generation command:

| File created in `secrets/` | Purpose |
| --- | --- |
| `backup_recipients` | Public recipient, kept on the server and used by the `backup` service. |
| `backup_identity` | Private identity, created with mode `600`, required to restore the data. |

The script uses `age-keygen` when installed; otherwise it builds the backup image and runs the tool through Docker.
It preserves existing keys, including a public recipient whose private identity has already been moved off the server.
Multiple public `age1…` recipients can be present, one per line.

The script prints an action to take: **copy `secrets/backup_identity` to your vault**, verify you can recover it,
then remove that copy from the server. Keep `secrets/backup_recipients` in place.
Without the private identity, backups cannot be restored.

On the server, from `deploy/`, prepare the destination with the user who deploys PICKET:

```sh
install -d -m 700 ../backups
chmod 700 secrets
chmod 644 secrets/backup_recipients
```

`backup.sh` and `rollout.sh` automatically supply the deployment user’s identity to Compose at runtime. No manual
UID/GID setup is needed, and scripts preserve the contents of `.env`. Create the directory and run the scripts as the same user.
`BACKUP_DIR=../backups` is already the default. Secrets generated by init are readable inside the container;
the `secrets/` directory stays protected on the host.

### Optional encryption of PICKET Docker volumes

The [encrypted-volume guide](./encrypted-volumes) describes the layout, separate root/deployment accounts, prerequisites,
complete existing-volume migration, checks and source retirement. Complete the first ordinary deployment below
before following it: the migration requires a running instance. Default self-hosted storage is unchanged.

Back up the complete recovery set described in [Disaster recovery](./disaster_recovery), not only the key/header.
The volume key in `/etc/picket/<project>/` and the private age identity used for SQL backups have different purposes.

## 4. First start

```sh
./rollout.sh ghcr.io/naposky/picket@sha256:5191b44e715f40c31c47e910317d58ca646995b7f2e0a66b4e394189dc667c5c
```

This is the public image for PICKET 2.0.0. Its `sha256:…` digest identifies the exact image contents; no additional
reference file is needed. If you build your own image, use its full immutable GHCR reference instead.

The script locks the deployment, pulls the image, builds the backup image and starts PostgreSQL and Traefik. It then
requires a verified encrypted backup **before** migrations, replaces the replicas, starts the daily backup service
and registers slash commands (only if their definition changed).

Application rollouts preserve existing PostgreSQL and Traefik containers. Backup, migration, command-registration
and monitoring operations do not reconcile their database dependencies. Apply infrastructure changes explicitly
during maintenance; use the [PostgreSQL upgrade procedure](./postgresql-upgrade) for a major-version change.

Finally, in the Developer Portal, set **Interactions Endpoint URL** to `https://<your host>/interactions`. Discord sends a
signed request to check it: the endpoint must answer, so complete this step once PICKET is running.

## 5. Check automatic tasks

The job-runner cleans up data every night around **03:00, Europe/Paris**: servers past their retention period,
journals older than 30 days and interaction records older than 7 days. No additional cron is needed.
Remove an old `purge` cron if you installed one. For a manual cleanup:

```sh
docker compose run --rm purge
```

The `backup` service runs daily at **03:30, Europe/Paris**. On startup it catches up if there has been no successful
backup for 24 hours; failed attempts are retried after fifteen minutes. It retains **at most five successful backups**,
daily and pre-migration combined, and removes those at least **30 days** old. The oldest is replaced after the new
archive is verified and published; a failed attempt does not evict it to make room.

```sh
docker compose ps backup
docker compose logs --tail=50 backup
```

The health check fails after 26 hours without a successful backup. Enable the
[operator monitoring](./monitoring) for Discord alerts and use the short
[disaster recovery procedure](./disaster_recovery) for restores and monthly checks.

## Upgrade an existing installation

Follow the [complete 2.0.0 migration guide](./migration). It orders deployment-file synchronisation, PostgreSQL
18 → 19, explicit infrastructure changes, application rollout, optional volume encryption and verification.
Do not apply the new PostgreSQL image to an old data directory or use a standard SQL backup to transfer Stats.

For later application-only updates, preserve `.env`, `secrets/`, `compose.encrypted.yml` and policy markers.
A bot image push does not update host scripts; normal `rollout.sh` preserves existing PostgreSQL/Traefik containers.
The default budgets remain 20 Discord REST requests/second and 10 database connections per bot replica; size
limits for simultaneous replicas, including deployment overlap.

## Behind Cloudflare

Use a dedicated host name for the interactions endpoint. Make sure **no challenge, bot protection or WAF rule** answers
`POST /interactions`: Discord must reach PICKET with the request body unchanged, otherwise the signature check fails
and Discord refuses the endpoint.

For an origin that should only accept HTTPS from Cloudflare, see
[Restrict port 443 to Cloudflare](./configuration#restrict-port-443-to-cloudflare).

## Optional automation

The rollout commands above are sufficient to update your instance. If you choose to automate, use your own scheduler or CI. The repository workflow and official instance access are documented separately for its [maintainers](../contributing/official-instance).

## How updates stay invisible

- Database changes are additive; the previous and the new version run together during the switch.
- A replica being stopped first reports itself as not ready, so Traefik stops sending it requests, then finishes the
  work in progress.
- The Discord gateway connection is held by one replica at a time. When it stops, it hands the session over and the next
  replica resumes it without reconnecting from scratch.

## Operating

- Bot and CLI logs are JSON on standard output, with a `version` field; events associated with a server also include
  its identifier. Secrets are not logged.
- `/healthz` and `/readyz` listen on an internal port that Traefik does not route.
- Backups are encrypted in `../backups` by default. A copy on the same disk does not protect against its loss: keep an
  independent copy with the same retention limits.
- Test a restore in an isolated environment: verify `picket.dump.age.sha256`, decrypt with the private identity and use
  `pg_restore --exit-on-error` on an empty database after creating this stack’s roles. The dump includes all servers’
  data despite row security, functions, policies, ownership and privileges; it excludes global roles and their
  passwords. It does not restore Discord messages or checked todo list items.
