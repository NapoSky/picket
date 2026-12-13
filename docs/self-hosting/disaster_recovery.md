# Disaster recovery — PICKET 2.0.0

If you configured automatic updates, pause them first. Use deployment files matching the backup, the same Compose project name and the
recorded **immutable application image digest**. [Version migration](./migration) covers upgrades of an available
installation. A release tag, SQL archive and LUKS data file are different recovery assets.

Run commands from **your own `deploy/` directory**, as its owner unless root is specified. Storage examples use the default Compose project `picket`. For another project, substitute its actual name in `/etc/picket/picket/`, `/run/picket-volumes/picket/` and the systemd service name. `<parent-of-deploy>` means the directory containing your `deploy/`. No GitHub workflow is required.

## Choose the recovery path

| Available material | Path | Stats history |
| --- | --- | --- |
| Existing encrypted host and containers intact | Unlock/resume | Preserved |
| Complete cold LUKS copy, private directory and deployment configuration | Full-storage reconstruction | Preserved as of the copy |
| SQL archive and its private age identity | Restore an empty PostgreSQL database | Excluded from these backups |
| Only a volume key and LUKS header, without data or SQL archive | No data to restore | Not recoverable from keys |

`secrets/backup_identity` decrypts SQL archives. `/etc/picket/<project>/volume.key` unlocks LUKS and remains on the
server for automatic restart. Neither replaces the other. See the [complete layout](./encrypted-volumes#layout-and-keys).

## Existing encrypted host

As root, change to your own `deploy/` directory, then run:

```sh
python3 ./encrypted-volumes.py status
python3 ./encrypted-volumes.py unlock
python3 ./encrypted-volumes.py resume
```

`unlock` reuses existing storage and never formats it. `resume` starts existing containers only. If containers
were deleted, reconstruct them below; do not run `init` against a recovered data file.

## Prepare a complete cold storage recovery set

This is a maintenance copy: PICKET must remain stopped while copying the `.luks` file. An ordinary live copy is
not a consistent PostgreSQL backup. `/run/picket-volumes/` contains decrypted data, not an encrypted backup.

Retain these together in a protected off-host recovery location:

| Material | Purpose |
| --- | --- |
| Entire deploy directory, including .env, secrets, generated override and markers | Matching runtime configuration |
| `<parent-of-deploy>/encrypted-volumes/picket.luks` | Complete encrypted data |
| Entire `/etc/picket/picket/`, including key, state, header and executable guard | Unlock identity and storage metadata |
| Running application digest, deployment UID/GID, project and deployment release/revision | Compatible reconstruction |

Protect the private files: they include decryption keys. A full copy also includes Stats and sessions excluded
from daily SQL backups. Keep these operational copies temporary, account for erasure requests and original retention
dates, and retire them when their purpose ends. SQL backup rotation does not manage full-storage copies.

Example in a root Bash session, from your own `deploy/` directory. `project` is your Compose project name (the default here); `vault` is an **already mounted and protected off-host location**, which you must replace with your own. The commands create `recovery-info.txt` to record the running image, UID/GID, project and path needed for reconstruction. The trap resumes PICKET even if copying fails; an incomplete set must not be used.

```bash
(
  set -euo pipefail
  project=picket
  vault=/mnt/private-vault
  deploy_dir="$(pwd -P)"
  mountpoint -q "$vault"
  recovery_dir="$vault/$project-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -m 700 "$recovery_dir"
  {
    docker inspect "$(docker compose ps -q picket)" --format '{{.Config.Image}}'
    stat -c 'deployment_uid_gid=%u:%g' .rollout.lock
    printf 'project=%s\ndeploy_dir=%s\n' "$project" "$deploy_dir"
  } > "$recovery_dir/recovery-info.txt"
  trap 'systemctl start "picket-volumes-$project.service"' EXIT
  systemctl stop "picket-volumes-$project.service"
  cp -a "$deploy_dir" "$recovery_dir/deploy"
  cp -a "/etc/picket/$project" "$recovery_dir/private"
  cp -a "$(dirname "$deploy_dir")/encrypted-volumes/$project.luks" "$recovery_dir/$project.luks"
  (cd "$recovery_dir" && sha256sum "$project.luks" > "$project.luks.sha256")
  touch "$recovery_dir/COMPLETE"
)
```

Also record the release supplying the scripts and infrastructure images. The digest in `volumes.json` can date
from the original encryption migration: use the **running digest recorded with this copy**, not that older value.

## Reconstruct on a replacement host

1. Install Docker/Compose and the [encryption prerequisites](./encrypted-volumes). Recreate the deployment account
   with its recorded UID/GID. Keep the same absolute paths and Compose project name.
2. Verify `COMPLETE` and the `.luks` checksum. Restore deploy to your `deploy/` directory, private to `/etc/picket/picket`,
   and the ciphertext to `<parent-of-deploy>/encrypted-volumes/picket.luks`. Preserve modes and owners: private directory
   root/700, private files root/600, **guard executable root/755**, storage directory root/700 and ciphertext root/600.
   Correct deployment ownership only inside `deploy/`.
3. Keep the recovered `.env`, override and markers. State must be `finalized`. Review erasures and elapsed retention
   before exposing the service. Update your DNS and any automation credentials if the host changed. Do not start a second
   bot while the old host still serves production.
4. As root, reconstruct with the full reference recorded with this recovery set:

   ```sh
   python3 ./encrypted-volumes.py recover --image ghcr.io/naposky/picket@sha256:REPLACE_WITH_THE_RECORDED_DIGEST
   python3 ./encrypted-volumes.py status
   systemctl is-active picket-volumes-picket.service
   ```

Then, from the same directory as the deployment account, run `python3 ./security-check.py --require`.

`recover` refuses a running PICKET project, an incomplete directory set or a missing PostgreSQL 19 cluster.
It unlocks the existing file, creates/validates Docker bind volumes, builds backup tools, refreshes the guards,
checks encryption and recreates normal runtime services selected by the recovered Compose profiles. It reinstalls
and starts the systemd service. It does **not** import SQL or run schema migrations. Use an image compatible with
the recovered data/configuration. Failure preserves the data; inspect `needs_attention` rather than initializing
replacement storage.

## Restore a SQL backup

Recover the directory containing `picket.dump.age`, `picket.dump.age.sha256` and `manifest.txt`, its private age
identity and deployment secrets. Use the compatible digest in the snapshot manifest; if it contains a tag or
`unknown`, obtain the immutable reference from the deployment record rather than treating `latest` as a recovery image. SQL backups exclude voice
history, dashboard sessions and OAuth state; this route does not reconstruct those facts. Other Docker volumes
(certificates, dashboards, metrics, logs and pending voice files) are not contained in a SQL archive either.

Prepare an installation from its matching release, restore `.env` and `secrets/`, then use `./init-secrets.sh` only
to add missing files. For a SQL-only replacement host, select a fresh ordinary PostgreSQL volume: do not copy old
encryption markers or `COMPOSE_FILE` pointing to a LUKS file you do not have. This path does not bootstrap LUKS;
optional encryption can follow a stable initial restoration/deployment. An existing unlocked encrypted installation
can also receive SQL, provided its target database is empty.

As the deployment account, with writers stopped and an **empty** target database:

```sh
docker compose stop picket picket-stats backup
./restore.sh restore ../backups/SNAPSHOT_DIRECTORY /path/to/private-age-identity
```

The wrapper enforces encrypted-volume checks when enabled, preserves an existing PostgreSQL container and runs
restoration without reconciling dependencies. The tool verifies the checksum, refuses a non-empty database, imports
the stream and checks ownership, purge support and forced tenant isolation. It does not start the bot. Review
post-snapshot erasures, then deploy its compatible image with `./rollout.sh <full-digest-reference>`. Discord messages,
checked todo items and later writes are not restored.

## Monthly SQL restore exercise

On an ordinary installation, as the deployment account:

```sh
./restore.sh verify ../backups/SNAPSHOT_DIRECTORY /path/to/private-age-identity
```

This uses an internal network and temporary database, without a second bot or production database mount. It verifies
the result, records `.last-restore-check` and removes the isolated project.

On an encrypted installation, provide a writable **encrypted scratch parent**. Prepare it as root from `deploy/`, on unlocked storage. The existing deployment lock supplies your
account’s UID/GID for ownership:

```sh
install -d -m 700 -o "$(stat -c %u .rollout.lock)" -g "$(stat -c %g .rollout.lock)" \
  /run/picket-volumes/picket/.restore-checks
```

Then, as the deployment account:

```sh
RESTORE_PGDATA_PARENT=/run/picket-volumes/picket/.restore-checks \
  ./restore.sh verify ../backups/SNAPSHOT_DIRECTORY /path/to/private-age-identity
```

The wrapper checks backing encryption before creating a unique directory and its bind volume. After removing the
temporary project, it deletes its database contents and directory. A plaintext parent is refused. Cleanup failure
returns an error; an abrupt process/host loss can leave encrypted scratch data to inspect. This scratch directory
is not a permanent application volume and does not change default self-hosted storage.

## Verify before reopening

Check `docker compose ps`, actual Stats expectations for the chosen path, a Discord command, monitoring targets
and `./backup.sh daily`. Resume your automation afterward only if you had configured it. A full host reboot is a separate operator exercise;
a successful service start alone is not represented as a production reboot test.

References: [PostgreSQL filesystem backup](https://www.postgresql.org/docs/19/backup-file.html),
[Docker volume recovery](https://docs.docker.com/engine/storage/volumes/#back-up-restore-or-migrate-data-volumes),
[LUKS header backup](https://man7.org/linux/man-pages/man8/cryptsetup-luksHeaderBackup.8.html).
