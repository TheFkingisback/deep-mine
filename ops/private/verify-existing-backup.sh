#!/usr/bin/env bash
set -euo pipefail
# Run on the existing Edu origin. The restore runs with no network or persistent data volume.
src=deep-mine-postgres-1
base=/var/backups/deep-mine
umask 077
install -d -m 0700 "$base"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
dump=$(mktemp "$base/deep-mine-$stamp-XXXXXXXX.dump")
restore="dm-restore-${stamp,,}-$RANDOM"
image=$(docker inspect -f '{{.Image}}' "$src")
cleanup() {
  if [[ -n "${owned:-}" ]]; then docker rm -fv "$owned" >/dev/null; fi
  if [[ -z "${validated:-}" ]]; then rm -f -- "$dump"; fi
}
trap cleanup EXIT
docker exec "$src" sh -ec 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-acl' >"$dump"
owned=$(docker run -d --name "$restore" --network none --memory 384m --tmpfs /var/lib/postgresql/data:rw,size=220m   -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=deepmine "$image")
for i in {1..60}; do
  if docker exec "$owned" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres -d deepmine -q'; then break; fi
  sleep 1
done
docker exec -i "$owned" pg_restore -U postgres -d deepmine --no-owner --no-acl --exit-on-error <"$dump"
# Compare all legacy account and game records without emitting their contents.
sql=$(cat <<'SQL'
SELECT 'User',count(*),md5(coalesce(string_agg(md5(row_to_json(t)::text),'' ORDER BY t.id),'')) FROM "User" t
UNION ALL SELECT 'Player',count(*),md5(coalesce(string_agg(md5(row_to_json(t)::text),'' ORDER BY t.id),'')) FROM "Player" t
UNION ALL SELECT 'PlayerInventory',count(*),md5(coalesce(string_agg(md5(row_to_json(t)::text),'' ORDER BY t.id),'')) FROM "PlayerInventory" t
UNION ALL SELECT 'PlayerCheckpoint',count(*),md5(coalesce(string_agg(md5(row_to_json(t)::text),'' ORDER BY t.id),'')) FROM "PlayerCheckpoint" t;
SQL
)
before=$(docker exec -i "$src" sh -ec 'exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<<"$sql")
after=$(docker exec -i "$owned" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d deepmine <<<"$sql")
[[ "$before" == "$after" ]]
sha256sum "$dump" >"$dump.sha256"
sha256sum --check --status "$dump.sha256"
validated=1
echo "RESTORE_OK $dump"
cut -d'|' -f1,2 <<<"$after"
if [[ -n "${MIGRATION_IMAGE_ID:-}" ]]; then
  [[ "$MIGRATION_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]]
  for pass in 1 2; do
    docker run --rm --network "container:$owned" --memory 256m \
      -e DATABASE_URL=postgresql://postgres@127.0.0.1/deepmine \
      "$MIGRATION_IMAGE_ID" node scripts/migrate.mjs
  done
  migrated=$(docker exec -i "$owned" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d deepmine <<<"$sql")
  [[ "$after" == "$migrated" ]]
  [[ "$(docker exec "$owned" psql -XAt -U postgres -d deepmine -c \
    "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename IN ('dm_rooms','dm_sessions','dm_blocks','dm_drops','dm_room_events')")" == 5 ]]
  echo "MIGRATION_OK two passes, five game tables, all legacy rows identical"
fi
