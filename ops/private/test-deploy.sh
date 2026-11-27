#!/usr/bin/env bash
set -euo pipefail
trap 'echo "Deploy verification failed at line $LINENO" >&2' ERR
cd /opt/deep-mine-private
test -f .deep-mine-private-v1
image=${1:?Immutable image ID required}
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
test "$(docker image inspect --format '{{.Id}}' "$image")" = "$image"
umask 077
work=$(mktemp -d ./releases/deploy-check-XXXXXXXX)
work=$(realpath "$work")
proj=dm-deploy-${work##*-}
proj=${proj,,}
export COMPOSE_PROJECT_NAME="$proj" STATIC_ROOT="$work/site" GAME_IMAGE="$image"
export GAME_PORT
GAME_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
export ALLOWED_ORIGINS=https://deep-mine.pontes.uk TRUSTED_PROXY_IPS=127.0.0.1 REQUIRE_SYNC_REPLICA=false
export JWT_SECRET
JWT_SECRET=$(openssl rand -hex 32)
password=$(openssl rand -hex 32)
export DATABASE_URL="postgresql://postgres:$password@$proj-db:5432/deepmine"
export COMPOSE_FILE="$work/docker-compose.yml:$work/network.yml"
cp /srv/deep-mine-release/{deploy.sh,docker-compose.yml} "$work/"
mkdir "$STATIC_ROOT"
echo retained >"$STATIC_ROOT/previous-release.txt"
cat >"$work/network.yml" <<EOF
networks:
  default:
    name: $proj
    external: true
EOF
cleanup() {
  docker compose down --timeout 8 >/dev/null 2>&1 || true
  if [[ -n "${fixture:-}" ]]; then docker rm -fv "$fixture" >/dev/null; fi
  if [[ -n "${broken:-}" ]]; then docker image rm "$proj-candidate:check" >/dev/null; fi
  if [[ -n "${db:-}" ]]; then docker rm -fv "$db" >/dev/null; fi
  if [[ -n "${network:-}" ]]; then docker network rm "$network" >/dev/null; fi
  case "$work" in /opt/deep-mine-private/releases/deploy-check-*) rm -rf -- "$work";; esac
}
trap cleanup EXIT
network=$(docker network create --internal "$proj")
db=$(docker run -d --network "$proj" --name "$proj-db" --memory 256m --tmpfs /var/lib/postgresql/data:rw,size=160m \
  -e "POSTGRES_PASSWORD=$password" -e POSTGRES_DB=deepmine postgres:16-alpine@sha256:20edbde7749f822887a1a022ad526fde0a47d6b2be9a8364433605cf65099416)
for i in {1..40}; do
  if docker exec "$db" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres -q'; then break; fi
  sleep 1
done
bash "$work/deploy.sh" >"$work/deploy.log" 2>&1
cid=$(docker compose ps -q server)
test "$(docker inspect -f '{{.Image}}' "$cid")" = "$image"
docker exec "$cid" node -e "fetch('http://127.0.0.1:9001/ready').then(r=>process.exit(r.ok?0:1))"
expected=$(sha256sum "$STATIC_ROOT/index.html")
test -s "$STATIC_ROOT/previous-release.txt"
if MIGRATION_DATABASE_URL=postgresql://invalid@127.0.0.1:1/deepmine bash "$work/deploy.sh" >"$work/failure.log" 2>&1; then
  echo 'Unexpected acceptance of failed schema migration' >&2; exit 1
fi
test "$(sha256sum "$STATIC_ROOT/index.html")" = "$expected"
test "$(docker compose ps -q server)" = "$cid"
test "$(docker inspect -f '{{.State.Health.Status}}' "$cid")" = healthy
fixture=$(docker create "$image")
docker commit --change 'CMD ["node","-e","process.exit(27)"]' "$fixture" "$proj-candidate:check" >/dev/null
broken=$(docker image inspect --format '{{.Id}}' "$proj-candidate:check")
if GAME_IMAGE="$broken" bash "$work/deploy.sh" >"$work/rollback.log" 2>&1; then
  echo 'Unexpected acceptance of an unhealthy release' >&2; exit 1
fi
cid=$(docker compose ps -q server)
test "$(docker inspect -f '{{.Image}} {{.State.Health.Status}}' "$cid")" = "$image healthy"
test "$(sha256sum "$STATIC_ROOT/index.html")" = "$expected"
echo 'PASS immutable deployment, retained assets, failed migration and automatic rollback of an unhealthy release'
