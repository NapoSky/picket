#!/usr/bin/env bash
# Planned PostgreSQL 18 -> 19 transfer, NOT a disaster-recovery backup restore.
# Stop application writers first. Source and target must already be running.
# Stream the full database without creating a dump file; retain source timestamps.
set -euo pipefail
cd "$(dirname "$0")"
source_container="${1:?usage: transfer-database.sh source-container target-container [source-db] [target-db]}"
target_container="${2:?provide a separate, empty PostgreSQL 19 target}"
source_db="${3:-picket}"
target_db="${4:-picket}"
[[ "$source_db" =~ ^[a-zA-Z0-9_]+$ && "$target_db" =~ ^[a-zA-Z0-9_]+$ ]] || exit 2
exec 9>.rollout.lock
flock -n 9 || { echo 'Another deployment or transfer is running' >&2; exit 1; }

source_sql() { docker exec "$source_container" psql -X -U postgres -d "$source_db" -v ON_ERROR_STOP=1 -Atqc "$1"; }
target_sql() { docker exec "$target_container" psql -X -U postgres -d "$target_db" -v ON_ERROR_STOP=1 -Atqc "$1"; }
[[ "$(source_sql 'SHOW server_version_num')" =~ ^18[0-9]{4}$ ]] || { echo 'Source must run PostgreSQL 18' >&2; exit 1; }
[[ "$(target_sql 'SHOW server_version_num')" =~ ^19[0-9]{4}$ ]] || { echo 'Target must run PostgreSQL 19' >&2; exit 1; }
for endpoint in source_sql target_sql; do
  active="$($endpoint "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename IN ('picket_app','picket_migrator')")"
  [[ "$active" = 0 ]] || { echo 'Stop application writers and migrations before transferring' >&2; exit 1; }
done
tables="$(target_sql "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p','v','m','S')")"
[[ "$tables" = 0 ]] || { echo 'Transfer refused: target database is not empty' >&2; exit 1; }

counts="$(source_sql "SELECT (SELECT count(*) FROM stats_voice_segments),(SELECT count(*) FROM stats_voice_events),(SELECT count(*) FROM stats_users),(SELECT count(*) FROM stats_channels),(SELECT count(*) FROM guild_settings),(SELECT count(*) FROM guild_registry)")"
[[ "$counts" =~ ^[0-9]+\|[0-9]+\|[0-9]+\|[0-9]+\|[0-9]+\|[0-9]+$ ]] || exit 1
IFS='|' read -r segments events users channels guilds registry <<< "$counts"

transfer() {
  printf '%s\n' 'BEGIN;'
  # A failed producer must NEVER emit COMMIT, even if its output was valid SQL.
  docker exec "$source_container" pg_dump --username=postgres --dbname="$source_db" --format=plain || return 1
  cat <<SQL
-- pg_dump sets row_security=off for its restore session. Re-enable policy
-- evaluation before invoking the non-superuser SECURITY DEFINER refresh.
SET LOCAL row_security = on;
DO \$\$ BEGIN
  IF (SELECT count(*) FROM public.stats_voice_segments) <> $segments
    OR (SELECT count(*) FROM public.stats_voice_events) <> $events
    OR (SELECT count(*) FROM public.stats_users) <> $users
    OR (SELECT count(*) FROM public.stats_channels) <> $channels
    OR (SELECT count(*) FROM public.guild_settings) <> $guilds
    OR (SELECT count(*) FROM public.guild_registry) <> $registry THEN
    RAISE EXCEPTION 'Transfer row-count verification failed';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid='public.guild_settings'::regclass AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner)='picket_migrator')
    OR EXISTS (SELECT FROM pg_roles WHERE rolname='picket_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Transfer ownership or isolation verification failed';
  END IF;
END \$\$;
SET LOCAL app.stats_scope = 'global';
SET LOCAL TimeZone = 'UTC';
DO \$\$ BEGIN
  IF NOT public.picket_stats_admin_refresh(transaction_timestamp(),transaction_timestamp()) THEN
    RAISE EXCEPTION 'Dashboard refresh failed';
  END IF;
END \$\$;
COMMIT;
SQL
}
transfer | docker exec -i "$target_container" psql -X -q -U postgres -d "$target_db" -v ON_ERROR_STOP=1
echo "Full database transfer committed: segments=$segments events=$events users=$users channels=$channels guilds=$guilds registry=$registry"
echo 'Keep the original volume until application and dashboard checks pass.'
