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
docker compose exec -T standby pg_dump -Fc -U postgres --no-owner --no-acl deepmine >"$file"
docker compose exec -T standby pg_restore --list <"$file" >/dev/null
out="$dest/deep-mine-$(date -u +%Y%m%dT%H%M%SZ).dump"
mv "$file" "$out"
sha256sum "$out" >"$out.sha256"
find "$dest" -maxdepth 1 -type f \( -name 'deep-mine-*.dump' -o -name 'deep-mine-*.dump.sha256' \) -mtime +14 -delete
