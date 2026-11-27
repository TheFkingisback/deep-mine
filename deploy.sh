#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
: "${GAME_IMAGE:?Set the image digest used by both origins}"
: "${STATIC_ROOT:?Set the Nginx document root}"
case "${REQUIRE_SYNC_REPLICA:-true}" in
  true|false) ;;
  *) echo "REQUIRE_SYNC_REPLICA must be true or false" >&2; exit 1 ;;
esac
[[ -d "$STATIC_ROOT" && "$STATIC_ROOT" != / ]] || exit 1
exec 9>"$STATIC_ROOT/../.deep-mine-deploy.lock"
flock -w 60 9
if [[ "$GAME_IMAGE" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  test "$(docker image inspect --format '{{.Id}}' "$GAME_IMAGE")" = "$GAME_IMAGE"
elif [[ "$GAME_IMAGE" =~ ^[^[:space:]@]+@sha256:[a-f0-9]{64}$ ]]; then
  docker compose pull server
else
  echo "Set GAME_IMAGE to the loaded immutable image ID or its registry digest" >&2
  exit 1
fi
previous=$(docker compose ps -q server)
if [[ -n "$previous" ]]; then previous=$(docker inspect --format '{{.Image}}' "$previous"); fi
migrate=(docker compose run --pull never --rm --no-deps -e "PGOPTIONS=-c lock_timeout=10s -c statement_timeout=120s" server node scripts/migrate.mjs)
if [[ -n "${MIGRATION_DATABASE_URL:-}" ]]; then
  DATABASE_URL="$MIGRATION_DATABASE_URL" "${migrate[@]}"
else
  "${migrate[@]}"
fi
stage=$(mktemp -d "$STATIC_ROOT/.deep-mine-XXXXXXXX")
container=$(docker create "$GAME_IMAGE")
trap 'docker rm "$container" >/dev/null; rm -rf -- "$stage"' EXIT
docker cp "$container:/app/public/." "$stage/"
test -s "$stage/index.html"
# Keep content-addressed assets available to already-open clients.
umask 022
find "$stage" -mindepth 1 -maxdepth 1 ! -name index.html -exec cp -R {} "$STATIC_ROOT/" \;
chmod 0644 "$stage/index.html"
if ! docker compose up -d --pull never --no-deps --wait --wait-timeout 60 server; then
  if [[ -n "$previous" ]]; then
    GAME_IMAGE="$previous" docker compose up -d --pull never --no-deps --wait --wait-timeout 60 server
  fi
  exit 1
fi
mv -f -- "$stage/index.html" "$STATIC_ROOT/index.html"
