#!/bin/sh
# Check the final images, including packages bundled outside the app lockfiles.
set -eu
# The connector is a static binary with no shell or package manager.
test "$(docker image inspect -f '{{.Config.User}}' "${CONNECTOR_IMAGE:?}")" = 65532:65532
run_connector() {
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    "$CONNECTOR_IMAGE" "$@"
}
run_connector version
help=$(run_connector tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:20241 run --help)
printf '%s\n' "$help" | grep -q -- '--token-file'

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
  -i --entrypoint sh "$BALANCER_IMAGE" -es <<'BALANCER_TEST'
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
      socat -T 3 - UNIX-CONNECT:/bridge/game.sock | tr -d "\r" | sed '/^$/,$d')
    echo "$headers" | grep -q "^HTTP/1.1 421 "
    check_header() {
      actual=$(printf '%s\n' "$headers" | grep -i "^$1:" | cut -d: -f2-)
      if [ "$actual" != " $2" ]; then
        echo "Missing, duplicate or unexpected $1" >&2
        exit 1
      fi
    }
    check_header Access-Control-Allow-Origin https://deep-mine.pontes.uk
    check_header Strict-Transport-Security "max-age=15552000; includeSubDomains"
    check_header X-Content-Type-Options nosniff
    check_header X-Frame-Options DENY
    check_header Content-Security-Policy "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'"
    check_header Permissions-Policy "camera=(), microphone=(), geolocation=(), usb=()"
    check_header Cross-Origin-Opener-Policy same-origin
    check_header Cross-Origin-Resource-Policy same-origin
    if echo "$headers" | grep -iq "^cross-origin-embedder-policy:"; then exit 1; fi
BALANCER_TEST
# Check Vite's final HTML inside the game image, including the script entry point.
docker run --rm -i --network none --entrypoint node "$GAME_IMAGE" --input-type=module <<'CLIENT_TEST'
import assert from 'node:assert/strict';
import { readFileSync, accessSync } from 'node:fs';
import { createRequire } from 'node:module';
// Check the dependency resolved by the deployed server after npm prune.
const require = createRequire('/app/server/dist/main.js');
const { version } = require('ws/package.json');
assert.match(version, /^8\.\d+\.\d+$/);
const [, minor, patch] = version.split('.').map(Number);
assert.ok(minor > 23 || (minor === 23 && patch >= 2), `ws ${version} is vulnerable to CVE-2026-162252 and CVE-2026-162253`);
console.log('ws', version);
const html = readFileSync('/app/public/index.html', 'utf8');
const policies = [...html.matchAll(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/gi)];
assert.equal(policies.length, 1);
const directives = policies[0][1].split(';').map(part => part.trim());
function checkDirective(name, sources) {
  assert.deepEqual(directives.filter(d => d.split(/\s/)[0] === name), [name + ' ' + sources]);
}
checkDirective('default-src', "'self'");
checkDirective('script-src', "'self'");
checkDirective('style-src', "'self'");
checkDirective('font-src', "'self'");
checkDirective('connect-src', "'self' wss://deep-mine.pontes.uk");
checkDirective('img-src', "'self' data: blob:");
checkDirective('media-src', "'self' data:");
checkDirective('worker-src', "'self' blob:");
assert.doesNotMatch(html, /<style\b|\sstyle\s*=/i);
const styles = [...html.matchAll(/<link\b[^>]*\bhref="(\/assets\/[\w.-]+\.css)"/gi)];
assert.ok(styles.length, 'Expected bundled CSS');
const css = styles.map(([, path]) => readFileSync('/app/public' + path, 'utf8')).join('\n');
assert.match(css, /#splash\b/);
assert.doesNotMatch(html + css, /fonts\.(googleapis|gstatic)\.com/i);
for (const family of ['bungee', 'fredoka']) {
  accessSync('/app/public/fonts/' + family + '-OFL.txt');
}
const fonts = [...css.matchAll(/url\(["']?(\/fonts\/[\w.-]+\.woff2?)["']?\)/g)];
assert.ok(fonts.length, 'Expected local web fonts');
for (const [, path] of fonts) accessSync('/app/public' + path);
const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
assert.ok(scripts.length > 0);
for (const script of scripts) {
  const src = script.match(/\ssrc="(\/assets\/[\w.-]+\.js)"/);
  assert.ok(src, 'Expected a bundled external script');
  accessSync('/app/public' + src[1]);
}
accessSync('/app/public/sw.js');
CLIENT_TEST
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
