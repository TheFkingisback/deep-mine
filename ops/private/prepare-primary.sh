#!/usr/bin/env bash
set -euo pipefail
trap 'echo "Private preparation failed at line $LINENO" >&2' ERR
cd /opt/deep-mine-private
test -f .deep-mine-private-v1
test "$(cat MODE)" = single-host-synthetic
source .env
: "${GAME_IMAGE:?}" "${EXPECTED_IMAGE_ID:?}"
test "$(docker image inspect --format '{{.Id}}' "$GAME_IMAGE")" = "$EXPECTED_IMAGE_ID"
test -s secrets/admin && test -s secrets/init.sql && test -s secrets/app.env && test -s secrets/pgpass
if ! docker network inspect deep-mine-private_private >/dev/null 2>&1; then
  if ip -4 route show | grep -q '^10\.246\.233\.'; then echo "Reserved Docker subnet already in use" >&2; exit 1; fi
fi
if [[ ! -s ports.env ]]; then
  listeners=$(ss -lntH | awk '{print $4}')
  choose_port() {
    local service=$1 port mapped
    shift
    mapped=$(docker compose -f compose.yml port "$service" "$1" 2>/dev/null || true)
    shift
    if [[ "$mapped" =~ ^127\.0\.0\.1:([0-9]+)$ ]]; then echo "${BASH_REMATCH[1]}"; return; fi
    for port in "$@"; do
      if ! grep -Eq ":${port}$" <<<"$listeners"; then echo "$port"; return; fi
    done
    echo "No available private port for $service" >&2; return 1
  }
  web_port=$(choose_port web 8443 19443 29443 39443)
  db_port=$(choose_port db 5432 25432 35432 45432)
  printf 'DM_HTTPS_PORT=%s\nDM_DB_PORT=%s\n' "$web_port" "$db_port" >ports.env.new
  mv ports.env.new ports.env
fi
source ports.env
grep -vE '^DM_(HTTPS|DB)_PORT=' .env >.env.new
cat ports.env >>.env.new
mv .env.new .env
pg_uid=$(docker run --rm --network none --entrypoint id postgres:16-alpine@sha256:20edbde7749f822887a1a022ad526fde0a47d6b2be9a8364433605cf65099416 -u postgres)
install -d -m 0700 data/db data/guard
chown "$pg_uid:$pg_uid" data/db data/guard
chown "$pg_uid:$pg_uid" secrets/pgpass
chmod 0400 secrets/pgpass
# Persist earlier assets when updating the private release.
install -d -m 0755 site
holder=$(docker create "$GAME_IMAGE")
tmp=$(mktemp -d ./releases/site-XXXXXXXX)
trap 'docker rm "$holder" >/dev/null; rm -rf -- "$tmp"' EXIT
docker cp "$holder:/app/public/." "$tmp/"
test -s "$tmp/index.html"
find "$tmp" -mindepth 1 -maxdepth 1 ! -name index.html -exec cp -R {} site/ \;
chmod -R a+rX site
chmod 0644 "$tmp/index.html"
docker compose -f compose.yml up -d db
for i in {1..60}; do
  if docker compose -f compose.yml exec -T db sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres -d deepmine -q'; then break; fi
  sleep 1
done
psql_db() { docker compose -f compose.yml exec -T db psql -X -q -v ON_ERROR_STOP=1 -U postgres -d deepmine "$@"; }
test "$(psql_db -Atc 'SELECT NOT pg_is_in_recovery()')" = t
if test -s data/guard/PG_VERSION; then
  docker compose -f compose.yml --profile single-host-test up -d guard
fi
docker compose -f compose.yml exec -T db sh -ec '
  line="host replication dm_replica 10.246.233.0/28 scram-sha-256"
  grep -Fxq "$line" "$PGDATA/pg_hba.conf" || echo "$line" >> "$PGDATA/pg_hba.conf"'
psql_db -c 'SELECT pg_reload_conf()' >/dev/null
psql_db <secrets/init.sql >/dev/null
docker run --rm --network deep-mine-private_private --env-file ./secrets/migrate.env "$GAME_IMAGE" node scripts/migrate.mjs
psql_db -c 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dm_game; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dm_game' >/dev/null
docker compose -f compose.yml --profile single-host-test up -d guard
for i in {1..90}; do
  test "$(psql_db -Atc "SELECT count(*) FROM pg_stat_replication WHERE application_name='local_guard' AND state='streaming'")" = 1 && break
  sleep 1
done
test "$(psql_db -Atc "SELECT count(*) FROM pg_stat_replication WHERE application_name='local_guard' AND state='streaming'")" = 1
# This explicitly named mode is reserved for synthetic single-host acceptance.
test "$(cat MODE)" = single-host-synthetic
psql_db -c "ALTER SYSTEM SET synchronous_standby_names='FIRST 1 (local_guard)'" >/dev/null
psql_db -c 'SELECT pg_reload_conf()' >/dev/null
docker compose -f compose.yml up -d --wait --wait-timeout 90 app web
mv "$tmp/index.html" site/index.html
docker compose -f compose.yml exec -T web nginx -s reload
while read -r asset; do
  curl --noproxy '*' -fsS -o /dev/null --cacert secrets/tls/ca.pem \
    --resolve "deep-mine.pontes.uk:$DM_HTTPS_PORT:127.0.0.1" "https://deep-mine.pontes.uk:$DM_HTTPS_PORT$asset"
done < <(grep -oE '/assets/[^" ]+' site/index.html | sort -u)
curl --noproxy '*' -fsS --cacert secrets/tls/ca.pem --resolve "deep-mine.pontes.uk:$DM_HTTPS_PORT:127.0.0.1" "https://deep-mine.pontes.uk:$DM_HTTPS_PORT/ready"
echo
sha256sum site/index.html
psql_db -Atc "SELECT application_name,state,sync_state FROM pg_stat_replication"
