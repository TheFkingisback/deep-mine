"""Fence the synthetic primary and promote a network-isolated copy of its remote standby."""

import argparse
from contextlib import ExitStack
import shlex
import time

from peer import command, connect

SQL = """
SELECT 'users',count(*),md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM "User" t
UNION ALL SELECT 'sessions',count(*),md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM dm_sessions t
UNION ALL SELECT 'rooms',count(*),md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM dm_rooms t
UNION ALL SELECT 'blocks',count(*),md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY room,x,y),'')) FROM dm_blocks t
UNION ALL SELECT 'drops',count(*),md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY id),'')) FROM dm_drops t
"""
CHECK = """source .env; port=${DM_HTTPS_PORT:-19443}
http_status() { curl -sS --max-time 6 --noproxy '*' -o /dev/null -w '%{http_code}' --cacert secrets/tls/ca.pem \
 --resolve "deep-mine.pontes.uk:$port:127.0.0.1" "https://deep-mine.pontes.uk:$port/ready"; }
"""
PSQL = (
    "docker compose -f compose.yml exec -T db psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c "
)


def rehearse(writer, peer):
    if (
        command(writer, "cat MODE") != "writer-synthetic"
        or command(peer, "cat MODE") != "peer-synthetic"
    ):
        raise ValueError("This drill requires a linked synthetic writer and peer")
    if command(writer, "cat cluster.id") != command(peer, "cat cluster.id"):
        raise ValueError("Different synthetic clusters")
    safe = """SELECT NOT EXISTS(SELECT FROM "User" WHERE email NOT LIKE '%@example.invalid')
      AND EXISTS(SELECT FROM dm_sessions WHERE room IS NOT NULL AND (state->>'gold')::int>0)
      AND EXISTS(SELECT FROM pg_stat_replication WHERE state='streaming' AND sync_state IN ('sync','quorum'))"""
    if command(writer, PSQL + shlex.quote(safe)) != "t":
        raise ValueError("Exercise needs an acknowledged sale and a synchronous peer")
    before = command(writer, PSQL + shlex.quote(SQL))
    for origin in (writer, peer):
        command(origin, CHECK + 'test "$(http_status)" = 200')
    started = time.monotonic()
    clone = (
        """dc=(docker compose -f compose.yml -f peer.yml)
image=$(docker inspect --format '{{.Image}}' "$("${dc[@]}" ps -q peer)")
source .env
pgdir="data/${DM_REPLICA_DIR:-peer}"
uid=$(stat -c %u "$pgdir")
restore() {
  if test -n "${clone_id:-}"; then docker rm -fv "$clone_id" >/dev/null; fi
  "${dc[@]}" up -d peer >/dev/null
}
trap restore EXIT
"${dc[@]}" stop -t 15 peer >/dev/null
test -f "$pgdir/standby.signal"
test ! -e "$pgdir/postmaster.pid"
clone_id=$(docker run -d --network none --memory 512m --user postgres \
  --tmpfs "/var/lib/postgresql/data:rw,size=256m,uid=$uid,gid=$uid,mode=0700" \
  --entrypoint sh "$image" -ec 'until test -f /tmp/recorded; do sleep 1; done; exec postgres -c primary_conninfo="" -c synchronous_standby_names="" -c listen_addresses=""')
tar -C "$pgdir" -cf - . | docker exec -i "$clone_id" tar -C /var/lib/postgresql/data -xf -
docker exec "$clone_id" touch /tmp/recorded
sql() { docker exec "$clone_id" psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c "$1"; }
for i in {1..60}; do docker exec "$clone_id" pg_isready -q -U postgres -d deepmine && break; sleep 1; done
test "$(sql 'SELECT pg_is_in_recovery()')" = t
docker exec "$clone_id" pg_ctl promote -w -t 30 -D /var/lib/postgresql/data >/dev/null
test "$(sql 'SELECT NOT pg_is_in_recovery()')" = t
sql 'BEGIN; CREATE TEMP TABLE promotion_probe(id int); INSERT INTO promotion_probe VALUES(1); ROLLBACK;' >/dev/null
echo BEGIN_FINGERPRINT
sql """
        + shlex.quote(SQL)
        + """
echo END_FINGERPRINT
"""
    )
    try:
        command(
            writer,
            """cid=$(docker compose -f compose.yml ps -q db)
test -n "$cid"
docker compose -f compose.yml stop -t 15 db
test "$(docker inspect --format '{{.State.Running}}' "$cid")" = false""",
        )
        for origin in (writer, peer):
            command(
                origin,
                CHECK
                + 'for i in {1..20}; do [[ "$(http_status)" = 503 ]] && exit 0; sleep 1; done; exit 1',
            )
        result = command(peer, clone)
        after = result.split("BEGIN_FINGERPRINT\n", 1)[1].split("\nEND_FINGERPRINT", 1)[0]
        if before != after:
            raise RuntimeError("Promoted copy differs from confirmed writer state")
    finally:
        command(writer, "docker compose -f compose.yml up -d db")
        for origin in (writer, peer):
            command(
                origin,
                CHECK
                + 'for i in {1..90}; do [[ "$(http_status)" = 200 ]] && exit 0; sleep 1; done; exit 1',
            )
    print(
        "PASS physical writer fenced, both origins returned 503, remote copy promoted in network isolation, five table fingerprints matched, original quorum recovered",
        round(time.monotonic() - started, 1),
        "s",
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for flag in ("writer", "writer-known-hosts", "peer", "peer-known-hosts", "identity"):
        p.add_argument("--" + flag, required=True)
    a = p.parse_args()
    with ExitStack() as stack:
        rehearse(
            connect(stack, a.writer, a.identity, a.writer_known_hosts),
            connect(stack, a.peer, a.identity, a.peer_known_hosts),
        )
