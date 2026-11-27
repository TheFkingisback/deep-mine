#!/usr/bin/env bash
set -euo pipefail
cd /opt/deep-mine-private
[[ -f .deep-mine-private-v1 && "$(cat MODE)" = peer-synthetic ]]
source .env
port=${DM_HTTPS_PORT:-19443}
unit=dm-private-pg-master.service
pid=$(systemctl show --value -p MainPID "$unit")
[[ "$pid" =~ ^[1-9][0-9]*$ ]]
ready() {
  curl --noproxy '*' --max-time 7 -sS -o /dev/null -w '%{http_code}' --cacert secrets/tls/ca.pem \
    --resolve "deep-mine.pontes.uk:$port:127.0.0.1" "https://deep-mine.pontes.uk:$port/ready"
}
[[ "$(ready)" = 200 ]]
docker compose -f compose.yml -f peer.yml exec -T app node --input-type=module -e '
import pg from "pg";
const clients = Array.from({length:14}, () => new pg.Client({
  connectionString:process.env.DATABASE_URL, connectionTimeoutMillis:15000
}));
try {
  const opened = await Promise.allSettled(clients.map(client => client.connect()));
  if (opened.some(result => result.status !== "fulfilled")) throw Error("Could not open 14 private database sessions");
  await Promise.all(clients.map(async client => {
    const r = await client.query("SELECT dm_can_write(true) AS ready");
    if (!r.rows[0].ready) throw Error("The writer lost its remote quorum");
  }));
  console.log("PASS 14 simultaneous private database connections");
} finally { await Promise.allSettled(clients.map(client=>client.end())); }'
start=$(date +%s%3N)
trap 'systemctl start dm-private-pg-master.service dm-private-pg.socket' EXIT
systemctl kill --kill-whom=main --signal=KILL "$unit"
closed=0
for i in {1..60}; do
  status=$(ready || true)
  if [[ "$status" = 503 ]]; then closed=1; fi
  replacement=$(systemctl show --value -p MainPID "$unit")
  if [[ "$closed" = 1 && "$status" = 200 && "$replacement" != 0 && "$replacement" != "$pid" ]]; then
    trap - EXIT
    printf 'PASS private database transport restarted automatically; admission closed then recovered in %d ms\n' "$(( $(date +%s%3N) - start ))"
    exit 0
  fi
  sleep 0.3
done
echo 'Transport recovery did not satisfy the acceptance checks' >&2
exit 1
