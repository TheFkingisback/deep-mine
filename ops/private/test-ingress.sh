#!/usr/bin/env bash
set -euo pipefail
cd /srv/deep-mine-release
test -f .deep-mine-owned && test -s origin.conf
cert=$(awk '$1=="ssl_certificate" {gsub(/;$/, "", $2); print $2}' origin.conf)
case "$cert" in /etc/ssl/deep-mine/origin.crt|/etc/ssl/deep-mine-prepared/origin.crt) ;; *) exit 1;; esac
tls=${cert%/*}
img=nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae
scratch=$(mktemp -d)
proxy=""
cleanup() {
  if [[ -n "$proxy" ]]; then docker rm -f "$proxy" >/dev/null; fi
  rm -f -- "$scratch/default.conf" "$scratch/response"
  rmdir -- "$scratch"
}
trap cleanup EXIT
cp origin.conf "$scratch/default.conf"
proxy=$(docker run -d -p 127.0.0.1::443 -v "$scratch:/etc/nginx/conf.d:ro" \
  -v "$tls:$tls:ro" -v "$PWD/site:$PWD/site:ro" "$img")
bound=$(docker port "$proxy" 443/tcp)
[[ "$bound" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
port=${BASH_REMATCH[1]}
host=deep-mine.pontes.uk
web=(curl --noproxy '*' --max-time 5 --silent --show-error --cacert "$tls/cloudflare-roots.pem" --resolve "$host:$port:127.0.0.1")
url="https://$host:$port"
for attempt in {1..20}; do
  if code=$("${web[@]}" -o /dev/null -w '%{http_code}' -H 'CF-Connecting-IP: 198.51.100.15' "$url/") && [[ "$code" = 403 ]]; then break; fi
  sleep 1
done
[[ "$code" = 403 ]]
# Allow the Docker host only inside this disposable copy to exercise the permitted path.
gateway=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$proxy")
[[ "$gateway" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
sed -i "/^    default 0;/a\    $gateway/32 1;" "$scratch/default.conf"
docker exec "$proxy" nginx -t
docker exec "$proxy" nginx -s reload
for attempt in {1..15}; do
  if "${web[@]}" -f "$url/" -o "$scratch/response" && cmp -s "$scratch/response" site/index.html; then break; fi
  sleep 1
done
cmp "$scratch/response" site/index.html
[[ "$("${web[@]}" -o /dev/null -w '%{http_code}' "$url/ready")" = 503 ]]
count=0
for asset in site/assets/*; do
  [[ -f "$asset" ]]
  "${web[@]}" -f "$url/assets/${asset##*/}" -o "$scratch/response"
  cmp "$scratch/response" "$asset"
  ((count+=1))
done
echo "PASS production certificate and SNI, direct request denied, unavailable backend returns 503, index and $count assets identical over HTTPS"
