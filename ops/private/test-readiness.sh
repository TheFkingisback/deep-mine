#!/usr/bin/env bash
set -euo pipefail
cd /opt/deep-mine-private
[[ -f .deep-mine-private-v1 ]]
exec 9>prepare.lock
flock -n 9
case "$(cat MODE)" in
  single-host-synthetic)
    compose=(docker compose --profile single-host-test -f compose.yml)
    standby=guard ;;
  peer-synthetic)
    compose=(docker compose -f compose.yml -f peer.yml)
    standby=peer
    # A quorum-loss drill needs exactly one eligible remote standby.
    "${compose[@]}" exec -T app node --input-type=module -e '
      import pg from "pg";
      const c=new pg.Client({connectionString:process.env.DATABASE_URL});
      await c.connect();
      try {
        const result=await c.query("SHOW synchronous_standby_names");
        if(!/^ANY 1 \([a-z][a-z0-9_]*\)$/i.test(result.rows[0].synchronous_standby_names)) process.exitCode=1;
      } finally {await c.end()}'
    ;;
  *) echo "Expected a synthetic replica" >&2; exit 1 ;;
esac
source .env
port=${DM_HTTPS_PORT:-19443}
curl_private=(curl --noproxy '*' --max-time 6 -sS --cacert secrets/tls/ca.pem --resolve "deep-mine.pontes.uk:$port:127.0.0.1")
url="https://deep-mine.pontes.uk:$port"
code() { "${curl_private[@]}" -o /dev/null -w '%{http_code}' "$@"; }
[[ "$(code "$url/ready")" = 200 ]]
restore() { "${compose[@]}" up -d "$standby"; }
trap restore EXIT
"${compose[@]}" stop -t 10 "$standby"
for i in {1..30}; do [[ "$(code "$url/ready")" = 503 ]] && break; sleep 1; done
[[ "$(code "$url/ready")" = 503 && "$(code "$url/health")" = 200 ]]
[[ "$(code -X POST -H 'Content-Type: application/json' --data '{}' "$url/api/register")" = 503 ]]
start=$(date +%s%3N)
restore
for i in {1..60}; do [[ "$(code "$url/ready")" = 200 ]] && break; sleep 1; done
[[ "$(code "$url/ready")" = 200 ]]
trap - EXIT
printf 'PASS replica interruption: health=200 readiness=503 registration=503; readiness recovered in %d ms\n' "$(( $(date +%s%3N) - start ))"
