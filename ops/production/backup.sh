#!/bin/sh
set -eu
umask 077
cd /srv/deep-mine-production
dest=/var/backups/deep-mine-production
install -d -m 0700 "$dest"
exec 9>"$dest/.backup.lock"
flock -n 9 || exit 0
file=$(mktemp "$dest/.incomplete-XXXXXXXX")
trap 'rm -f -- "$file"' EXIT
if [ -f /var/lib/sentinel-commercial-cutovers/deepmine/20261128/exposed.json ]; then
    db_exec() { docker exec -i -u postgres sentinel-infrastructure-postgres-1 "$@"; }
    port=5432
    identity=$(db_exec psql -XAtqw -d deepmine -c "SELECT system_identifier FROM pg_control_system()")
    test "$identity" = 7712954791915974684
elif [ -f ha/ACTIVE ]; then
    db_exec() { docker compose --project-directory "$PWD/ha" -f "$PWD/ha/cluster.yml" --profile database exec -T database "$@"; }
    port=25434
else
    db_exec() { docker compose exec -T standby "$@"; }
    port=5432
fi
db_exec pg_dump -p "$port" -Fc -U postgres --no-owner --no-acl deepmine >"$file"
db_exec pg_restore --list <"$file" >/dev/null
out="$dest/deep-mine-$(date -u +%Y%m%dT%H%M%SZ).dump"
mv "$file" "$out"
sha256sum "$out" >"$out.sha256"
find "$dest" -maxdepth 1 -type f \( -name 'deep-mine-*.dump' -o -name 'deep-mine-*.dump.sha256' \) -mtime +14 -delete
