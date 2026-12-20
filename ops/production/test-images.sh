#!/bin/sh
# Check the final images, including packages bundled outside the app lockfiles.
set -eu
for image in "${GAME_IMAGE:?}" "${SITE_IMAGE:?}" "${BALANCER_IMAGE:?}"; do
  docker run --rm --network none --entrypoint sh "$image" -ec '
    check_version() {
      installed=$(apk --repositories-file /dev/null info -v | grep "^$1-[0-9]")
      echo "$installed"
      test -n "$installed"
      version=${installed#"$1"-}
      case "$(apk version -t "$version" "$2")" in
        "="|">") ;;
        *) exit 1 ;;
      esac
    }
    check_version busybox 1.37.0-r35
    for package in busybox-binsh ssl_client; do
      if apk --repositories-file /dev/null info -e "$package"; then check_version "$package" 1.37.0-r35; fi
    done
    check_version musl 1.2.6-r3
    check_version libssl3 3.5.10-r0
    check_version libcrypto3 3.5.10-r0
    if apk --repositories-file /dev/null info -e openssl; then check_version openssl 3.5.10-r0; fi
    if apk --repositories-file /dev/null info -e libxml2; then check_version libxml2 2.13.9-r5; fi
  '
done
BALANCER_CONFIG=${BALANCER_CONFIG:-"$(cd "$(dirname "$0")" && pwd)/haproxy.cfg"}
test -s "$BALANCER_CONFIG"
# Exercise socket creation as the image user without touching the host network.
docker run --rm --network none --sysctl net.ipv4.ip_nonlocal_bind=1 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /bridge:uid=99,gid=65532,mode=0750 \
  -v "$BALANCER_CONFIG:/usr/local/etc/haproxy/haproxy.cfg:ro" \
  --entrypoint sh "$BALANCER_IMAGE" -ec '
    test "$(id -u):$(id -g)" = 99:65532
    cfg=/usr/local/etc/haproxy/haproxy.cfg
    haproxy -c -f "$cfg"
    docker-entrypoint.sh haproxy -f "$cfg" &
    pid=$!
    trap "kill -TERM $pid 2>/dev/null || true" EXIT
    for i in 1 2 3 4 5; do
      if test -S /bridge/admin.sock && test -S /bridge/game.sock; then break; fi
      sleep 1
    done
    kill -0 "$pid"
    test "$(stat -c %u:%a /bridge/admin.sock)" = 99:600
    test "$(stat -c %u:%g:%a /bridge/game.sock)" = 99:65532:660
    headers=$(printf "GET /ready HTTP/1.1\r\nHost: invalid.invalid\r\nConnection: close\r\n\r\n" |
      socat -T 3 - UNIX-CONNECT:/bridge/game.sock | tr -d "\r")
    echo "$headers" | grep -q "^HTTP/1.1 421 "
    echo "$headers" | grep -iqx "access-control-allow-origin: https://deep-mine\.pontes\.uk"
    echo "$headers" | grep -iq "^strict-transport-security: max-age="
    echo "$headers" | grep -iqx "x-content-type-options: nosniff"
    echo "$headers" | grep -iqx "x-frame-options: DENY"
    echo "$headers" | grep -iq "^content-security-policy: frame-ancestors "
  '
docker run --rm --network none --entrypoint sh "$GAME_IMAGE" -ec '
  test "$(id -u)" != 0
  # Node links its own OpenSSL, independently of the Alpine packages.
  for spec in node:22.24.0 openssl:3.5.10; do
    name=${spec%:*}
    version=$(node -p "process.versions.$name")
    echo "$name $version"
    case "$(apk version -t "$version" "${spec#*:}")" in
      "="|">") ;;
      *) exit 1 ;;
    esac
  done
  if command -v npm || command -v corepack; then exit 1; fi
  packages=$(find /usr/local /app -type d \( \
    -name cross-spawn -o -name tar -o -name brace-expansion -o -name ip-address \
    -o -name pacote -o -name picomatch -o -name sigstore \))
  if [ -n "$packages" ]; then
    echo "Unexpected packages in the game runtime: $packages" >&2
    exit 1
  fi
'
# Validate the actual virtual host without binding the production port on the host.
if [ -z "${SITE_CONFIG:-}" ]; then
  SITE_CONFIG=$(mktemp)
  trap 'rm -f "$SITE_CONFIG"' EXIT
  sed 's/VPN_ADDRESS/10.246.85.1/g; s/ORIGIN_NAME/fkb1/g' "$(dirname "$0")/site.conf.in" > "$SITE_CONFIG"
fi
test -s "$SITE_CONFIG"
docker run --rm --network none --sysctl net.ipv4.ip_nonlocal_bind=1 \
  -v "$SITE_CONFIG:/etc/nginx/conf.d/default.conf:ro" "$SITE_IMAGE" nginx -t
