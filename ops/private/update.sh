#!/usr/bin/env bash
set -euo pipefail
cd /opt/deep-mine-private
[[ -f .deep-mine-private-v1 && "$1" =~ ^sha256:[0-9a-f]{64}$ ]]
mode=$(cat MODE)
case "$mode" in writer-synthetic|peer-synthetic|single-host-synthetic) ;; *) exit 1 ;; esac
compose=(docker compose -f compose.yml)
if [[ "$mode" = peer-synthetic ]]; then compose+=(-f peer.yml); fi
umask 077
exec 9>prepare.lock
flock -w 30 9
target="deep-mine:private-${1:7:12}"
image_id=$(docker image inspect --format '{{.Id}}' "$target")
printf '%s\n' "$@" | grep -Fx "$image_id" >/dev/null
temp=$(mktemp -d ./releases/update-XXXXXXXX)
holder=$(docker create "$target")
cleanup() { docker rm "$holder" >/dev/null; rm -rf -- "$temp"; }
trap cleanup EXIT
docker cp "$holder:/app/public/." "$temp/site"
test -s "$temp/site/index.html"
cp -p .env "$temp/previous.env"
cp -p site/index.html "$temp/previous.html"
if ! cmp -s nginx.conf nginx.candidate; then
  docker run --rm --network none -v "$PWD/nginx.candidate:/etc/nginx/conf.d/default.conf:ro" \
    -v "$PWD/secrets/tls:/run/dm-tls:ro" --entrypoint nginx \
    nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae -t
  # The running container bind-mounts this inode. Reload after the contents are complete.
  cp nginx.candidate nginx.conf
  "${compose[@]}" exec -T web nginx -s reload
fi
if [[ "$mode" != peer-synthetic ]]; then
  docker run --rm --network deep-mine-private_private --env-file secrets/migrate.env "$target" node scripts/migrate.mjs
fi
rollback() {
  trap - ERR
  cp -p "$temp/previous.env" .env
  cp -p "$temp/previous.html" site/index.html
  "${compose[@]}" up -d --wait --wait-timeout 90 app
}
trap rollback ERR
find "$temp/site" -mindepth 1 -maxdepth 1 ! -name index.html -exec cp -R {} site/ \;
chmod -R a+rX site
sed -e "s|^GAME_IMAGE=.*|GAME_IMAGE=$target|" -e "s|^EXPECTED_IMAGE_ID=.*|EXPECTED_IMAGE_ID=$image_id|" .env >.env.new
mv .env.new .env
"${compose[@]}" up -d --wait --wait-timeout 90 app
source .env
port=${DM_HTTPS_PORT:-19443}
web=(curl --noproxy '*' -fsS --max-time 12 --cacert secrets/tls/ca.pem --resolve "deep-mine.pontes.uk:$port:127.0.0.1")
base="https://deep-mine.pontes.uk:$port"
while read -r path; do "${web[@]}" -o /dev/null "$base$path"; done < <(grep -oE '/assets/[^" ]+' "$temp/site/index.html" | sort -u)
"${web[@]}" "$base/ready"
chmod 0644 "$temp/site/index.html"
mv "$temp/site/index.html" site/index.html
trap - ERR
echo
echo "Private $mode updated to $target"
