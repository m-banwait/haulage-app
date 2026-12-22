#!/bin/sh
# Restore a backup over the live database (runs in the postgres image).
#   BACKUP=haulage-YYYYMMDD-HHMMSS  CONFIRM=RESTORE  are both required.
# 1. Takes a safety backup of the current data first.
# 2. Restores into a new database, then swaps it in. The current database is kept, renamed
#    haulage_before_restore_<time>, so the restore itself can be undone.
# 3. Unpacks the backup's files next to the existing ones (nothing is deleted).
#
# Rehearsal (infra/RUNBOOK.md): RESTORE_REHEARSAL_DB=<scratch database> runs the same steps against
# that scratch database instead of "haulage", with the safety backup and files in a throwaway
# folder. The live database and files are not touched.
set -eu
if [ "${CONFIRM:-}" != "RESTORE" ] || [ -z "${BACKUP:-}" ]; then
  echo "To restore, stop the app first (docker compose stop app worker), then run:" >&2
  echo '  $env:BACKUP="haulage-YYYYMMDD-HHMMSS"; $env:CONFIRM="RESTORE"; docker compose run --rm restore' >&2
  exit 1
fi
target="haulage"
safety_dir="/backups"
files_dir="/files"
if [ -n "${RESTORE_REHEARSAL_DB:-}" ]; then
  echo "$RESTORE_REHEARSAL_DB" | grep -Eq '^haulage_rehearsal[a-z0-9_]{0,30}$' || {
    echo "A rehearsal database name must start with haulage_rehearsal." >&2
    exit 1
  }
  target="$RESTORE_REHEARSAL_DB"
  safety_dir="/tmp/rehearsal"
  files_dir="/tmp/rehearsal/files"
  mkdir -p "$files_dir"
  echo "REHEARSAL: restoring into $target. The live database and files are not touched."
fi
cd /backups
name="${BACKUP%.dump}"
[ -f "$name.dump" ] && [ -f "$name-files.tar.gz" ] || { echo "Backup $name not found in the backups folder." >&2; exit 1; }
if [ -f "$name.sha256" ]; then
  sha256sum -c "$name.sha256" >/dev/null || { echo "The backup files do not match their checksums. Nothing was changed." >&2; exit 1; }
fi
export PGHOST=db PGUSER=haulage
t=$(date +%Y%m%d-%H%M%S)
echo "Safety backup of the current data first ..."
pg_dump -Fc -f "$safety_dir/pre-restore-$t.dump" "$target"
tar -czf "$safety_dir/pre-restore-$t-files.tar.gz" -C "$files_dir" .
echo "  saved $safety_dir/pre-restore-$t.dump and $safety_dir/pre-restore-$t-files.tar.gz"

staging="${target}_restoring"
psql -q -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS $staging WITH (FORCE)"
psql -q -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE $staging"
pg_restore --no-owner --exit-on-error -d "$staging" "$name.dump"
old="${target}_before_restore_$(echo "$t" | tr '-' '_')"
# Close any remaining connections, then swap the databases in one transaction.
psql -q -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$target' AND pid <> pg_backend_pid()" >/dev/null
psql -q -v ON_ERROR_STOP=1 -d postgres -1 -c "ALTER DATABASE $target RENAME TO $old; ALTER DATABASE $staging RENAME TO $target;"
tar -xzf "$name-files.tar.gz" -C "$files_dir"
psql -q -d "$target" -c "INSERT INTO backup_run (kind, ok, backup_name, details) VALUES ('restore', true, '$name', '{\"previous_database\":\"$old\",\"safety_backup\":\"pre-restore-$t\",\"rehearsal\":$([ "$target" = haulage ] && echo false || echo true)}')" || true
echo "Restored $name into $target. The previous database is kept as $old."
if [ "$target" = "haulage" ]; then
  echo "Start the app again: docker compose up -d"
fi
