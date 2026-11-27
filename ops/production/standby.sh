#!/bin/sh
set -eu
export PGPASSFILE=/run/dm-pgpass
if [ ! -e "$PGDATA" ]; then
    seed=$(mktemp -d /var/lib/postgresql/data/.seeding-XXXXXXXX)
    trap 'rm -rf -- "$seed"' EXIT
    pg_basebackup -D "$seed" -R -X stream -c fast -w \
        -d "host=$DM_UPSTREAM port=$DM_UPSTREAM_PORT user=dm_replica application_name=$DM_PG_NAME passfile=$PGPASSFILE sslmode=disable"
    test -f "$seed/standby.signal"
    mv "$seed" "$PGDATA"
    trap - EXIT
fi
test -f "$PGDATA/standby.signal"
exec postgres
