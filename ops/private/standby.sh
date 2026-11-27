#!/bin/sh
set -eu
: "${DM_UPSTREAM:?}" "${DM_UPSTREAM_PORT:?}" "${DM_PG_NAME:?}"
case "$DM_UPSTREAM$DM_UPSTREAM_PORT$DM_PG_NAME" in *[!a-zA-Z0-9_.-]*) exit 2 ;; esac
export PGPASSFILE=/run/dm-pgpass
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  pg_basebackup -D "$PGDATA" -R -X fetch --compress=server-gzip:1 -c fast -w \
    -d "host=$DM_UPSTREAM port=$DM_UPSTREAM_PORT user=dm_replica application_name=$DM_PG_NAME passfile=$PGPASSFILE sslmode=disable"
fi
test -f "$PGDATA/standby.signal" || { echo 'Expected a seeded physical standby' >&2; exit 1; }
exec postgres
