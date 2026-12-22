#!/bin/sh
# Restore check, step 1 of 2 (runs in the postgres image).
# Restores a backup into a separate scratch database, "haulage_restore_check", and unpacks its
# files into a scratch folder. Your live database and files are only read, never changed.
#   BACKUP=haulage-YYYYMMDD-HHMMSS  (optional; the newest backup when empty)
set -eu
cd /backups
if [ -n "${BACKUP:-}" ]; then
  name="${BACKUP%.dump}"
else
  name="$(ls -1 haulage-*.dump 2>/dev/null | grep -v -- '-files' | sort | tail -n 1 | sed 's/\.dump$//')"
fi
if [ -z "$name" ] || [ ! -f "$name.dump" ]; then
  echo "No backup found. Run: docker compose run --rm backup" >&2
  exit 1
fi
if [ ! -f "$name-files.tar.gz" ]; then
  echo "The files archive $name-files.tar.gz is missing. Keep each pair of backup files together." >&2
  exit 1
fi
echo "Checking backup $name ..."
if [ -f "$name.sha256" ]; then
  sha256sum -c "$name.sha256" >/dev/null || { echo "The backup files do not match their checksums." >&2; exit 1; }
  echo "  checksums match"
fi
db_bytes=$(stat -c %s "$name.dump")
files_bytes=$(stat -c %s "$name-files.tar.gz")

export PGHOST=db PGUSER=haulage
psql -q -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS haulage_restore_check WITH (FORCE)"
psql -q -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE haulage_restore_check"
pg_restore --no-owner --exit-on-error -d haulage_restore_check "$name.dump"
echo "  database restored into haulage_restore_check"

rm -rf /restore/files && mkdir -p /restore/files
tar -xzf "$name-files.tar.gz" -C /restore/files
echo "  files unpacked: $(find /restore/files -type f | wc -l)"
printf '{"backup":"%s","database_bytes":%s,"files_bytes":%s}\n' "$name" "$db_bytes" "$files_bytes" > /restore/meta.json
