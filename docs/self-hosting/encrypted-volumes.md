# Encrypted PICKET volumes

Encryption is optional for self-hosted installations. It covers this Compose project's named data volumes using
one LUKS regular file. It does not encrypt a host disk, change Docker's data root or configure other projects.
Host logs and bind-mounted deployment secrets are outside that storage boundary.

## Layout and keys

Run commands from **your own `deploy/` directory**, as its owner unless root is specified. The supplied Compose project defaults to `picket`; if your installation uses another name, keep it and substitute it in the paths and service names below. `<parent-of-deploy>` means the directory containing your `deploy/`, wherever you installed it.

| Location | Owner / mode | Purpose |
| --- | --- | --- |
| `deploy/` | Deployment account | Versioned scripts, `.env`, `secrets/` and generated `compose.encrypted.yml` |
| `<parent-of-deploy>/encrypted-volumes/` | root / `700` | Contains the regular `picket.luks` storage file, root / `600` |
| `/etc/picket/picket/` | root / `700` | Private storage state and unlock material, outside deployment synchronisation |
| `/etc/picket/picket/volume.key` | root / `600` | Automatic unlock key, retained on the server |
| `/etc/picket/picket/luks-header.backup` | root / `600` | LUKS header recovery copy; not a backup of volume contents |
| `/etc/picket/picket/volumes.json` | root / `600` | Storage paths, identity and migration state |
| `/etc/picket/picket/volume-guard` | root / `755` | Executable mounted read-only into protected containers |
| `/etc/systemd/system/picket-volumes-picket.service` | root / `644` | Unlocks storage and resumes existing containers |
| `/run/picket-volumes/picket/` | Managed by the helper | Decrypted runtime mount; do not copy it as an encrypted backup |

`secrets/backup_identity` is a different key: it decrypts SQL backup archives made with `age`. It does not unlock
LUKS. Conversely, `volume.key` does not decrypt those SQL archives. Keep recovery copies of the keys outside the
server. Keeping only a key and header cannot recover a lost `.luks` data file.

The separation is deliberate: `deploy/` belongs to your deployment account, while `/etc/picket/<project>/` contains root-only files. This protects keys and state from ordinary synchronisation and ownership corrections. If ownership needs correction, limit it to `deploy/` using your actual account. Do not recursively change ownership of its parent: the sibling encrypted file must remain root-owned.

## 1. Prepare an existing installation

Complete the [version migration](./migration) first, including PostgreSQL 19 and an ordinary successful deployment.
The helper migrates an **already running** installation: exactly one stable bot replica, a running database and
the existing Stats schema. A fresh installation must complete its first deployment before this procedure.

If you configured automatic updates, pause them for the maintenance window. Copy the complete `deploy/` directory, including
`volume-guard/` and `backup/`, while preserving `.env`, `secrets/` and any generated `compose.encrypted.yml`.
Keep the deployment account for normal rollouts and backups; use a separate administrator/root session for
storage operations. The deployment account does not need sudo privileges.

Required host tools: Python 3, cryptsetup, e2fsprogs, rsync, systemd and util-linux (`findmnt`, `lsblk`, `losetup`,
`mount`). The first preparation builds the guard with Docker; Go is not required on the host. PICKET installs no
host package automatically. Reserve space for the new file **and** the retained original volumes. The default
capacity is at least 16 GiB and grows with existing usage; `init --size-gib <n>` selects a larger capacity.

As the deployment account:

```sh
python3 ./encrypted-volumes.py plan
docker compose ps
./backup.sh pre-migration
```

Confirm the planned volume names match the actual installation. A SQL backup is a fallback for configuration;
it excludes Stats history. The volume migration itself preserves the complete live contents and their timestamps.

## 2. Prepare storage, without stopping PICKET

In an administrator/root session (if needed, enter it with `sudo -i` from an authorised administrator),
change to the same `deploy/` directory using its actual absolute path, then run:

```sh
python3 ./encrypted-volumes.py init
python3 ./encrypted-volumes.py status
```

Wait for `Prepared …` and state `prepared`. Save recovery copies of the printed key and header paths in your vault.
Do not rerun `init` against an existing preparation or recovered storage; it is not an unlock or repair command.

## 3. Switch during maintenance

Still as root:

```sh
python3 ./encrypted-volumes.py migrate
```

The helper takes another verified backup using the deployment owner's UID/GID, stops PICKET's services, copies
each volume cold and verifies rsync checksums. It explicitly creates and inspects every destination bind volume;
an existing ordinary volume with the same name is refused. SQL counts/hashes must match before application writers
restart. The running application image is retained. The source volumes remain available at this stage.

After success:

```sh
python3 ./encrypted-volumes.py status
docker compose ps
python3 ./security-check.py --require
```

State must be `migrated`. Check **actual historical Stats**, Discord features and monitoring. The strict check
still sees the retained plaintext source volumes, so it can report those until finalisation; it must not be used
to justify deleting an unidentified volume. Inspect suspicious destinations, replacing `VOLUME_NAME`:

```sh
docker volume inspect VOLUME_NAME --format '{{.Name}} {{json .Options}}'
```

A name beginning with `picket_enc_` alone is not proof of encryption. Preserve both source and destination if checks fail.

## 4. Retire originals and enable enforcement

After the functional checks, remove only identified obsolete recovery containers/volumes from older database
operations; Docker refuses volumes referenced even by stopped containers. Never use a global volume prune.
Then, as root:

```sh
python3 ./encrypted-volumes.py finalize
python3 ./encrypted-volumes.py status
systemctl is-enabled picket-volumes-picket.service
systemctl is-active picket-volumes-picket.service
```

Then return to the account that owns `deploy/`, in the same directory, to verify access for the account
that will run rollouts:

```sh
python3 ./security-check.py --require
```

Expected: `finalized`, `enabled`, `active`, and a successful check of every configured volume. Finalisation checks
the actual destination options and all source references **before** removing source volumes, then enables strict
rollout enforcement. If it stops, inspect the reported phase and volume inventory; do not assume completion.

Resume your automatic updates only if you had configured them, then validate one normal rollout. The preflight must pass, the guards must refresh
and PostgreSQL must remain running. Preserve the generated override and both policy markers in `secrets/`.

## Restart and recovery

After an ordinary host restart, the per-project systemd service unlocks storage and starts the recorded existing
containers. `resume` does not recreate deleted containers or recover a lost host. See [disaster recovery](./disaster_recovery)
for the complete file set and reconstruction order.

```sh
python3 ./encrypted-volumes.py status
python3 ./encrypted-volumes.py unlock
python3 ./encrypted-volumes.py resume
```

Before writers restart, migration failures try to restore the original configuration/services. After writers have
started, preserve the encrypted destination: it can contain newer data than the sources. A `needs_attention` or
`copy_failed` state requires inspection, not another `init` or a blind replay of `migrate`.
