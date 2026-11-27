"""Planned switchover of the synthetic cluster. The old primary must be reachable for fencing."""

import argparse
from contextlib import ExitStack
import re
import secrets
import shlex
import time
from pathlib import Path

from peer import command, configure, connect, file, ensure_relay, provision_transport
from stage import REMOTE


def retire_receiver(old):
    command(
        old,
        """test -f .deep-mine-private-v1
case "$(cat MODE)" in fenced-synthetic|peer-synthetic) ;; *) exit 1;; esac
test -f .link-user-owned
test "$(getent passwd dmprivlink | cut -d: -f6)" = /var/lib/dmprivlink
exec 9>link/keys.lock; flock -w 10 9
install -o root -g root -m 0644 /dev/null /var/lib/dmprivlink/.ssh/authorized_keys
archived=$(mktemp -d link/retired-receiver-XXXXXXXX)
for member in link/peers/*; do if test -f "$member"; then mv "$member" "$archived/"; fi; done""",
    )


def switchover(old, new, old_ip, new_ip, replica_name):
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,30}", replica_name) or old_ip == new_ip:
        raise ValueError("Select two distinct hosts and a replica name")
    if command(old, "cat MODE") != "writer-synthetic" or command(new, "cat MODE") != "peer-synthetic":
        raise ValueError("Expected one synthetic writer and its remote standby")
    if command(old, "cat cluster.id") != command(new, "cat cluster.id"):
        raise ValueError("Different rehearsal credentials")
    psql = (
        "docker compose -f compose.yml exec -T db psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c "
    )
    replica = "docker compose -f compose.yml -f peer.yml exec -T peer psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c "
    fingerprint = "SELECT system_identifier FROM pg_control_system()"
    if command(old, psql + shlex.quote(fingerprint)) != command(new, replica + shlex.quote(fingerprint)):
        raise ValueError("Standby belongs to another PostgreSQL cluster")
    safe = """SELECT NOT EXISTS(SELECT FROM "User" WHERE email NOT LIKE '%@example.invalid')
      AND EXISTS(SELECT FROM dm_sessions WHERE room IS NOT NULL AND (state->>'gold')::int>0)"""
    if command(old, psql + shlex.quote(safe)) != "t":
        raise ValueError("Requires a synthetic-only populated checkpoint")
    if command(old, psql + shlex.quote("SELECT rolcanlogin FROM pg_roles WHERE rolname='dm_game'")) != "t":
        raise ValueError("Game access was already disabled on the source")
    admin = "docker compose -f compose.yml exec -T -e PGOPTIONS='-c synchronous_commit=local' db psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c "
    name = command(new, "docker compose -f compose.yml -f peer.yml exec -T peer printenv DM_PG_NAME")
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,30}", name):
        raise ValueError("Invalid source replication name")
    eligible = (
        "SELECT count(*) FROM pg_stat_replication WHERE application_name='"
        + name
        + "' AND state='streaming' AND sync_state IN ('sync','quorum')"
    )
    if command(old, psql + shlex.quote(eligible)) != "1":
        raise ValueError("Candidate is not an eligible synchronous standby")
    other = (
        "SELECT count(*) FROM pg_stat_replication WHERE application_name NOT IN ('local_guard','"
        + name
        + "')"
    )
    if command(old, psql + shlex.quote(other)) != "0":
        raise ValueError("Drain the other synthetic replicas before this isolated rehearsal")
    # A third app must already have been drained before running this exercise.
    for c in (old, new):
        command(
            c, "test -f .deep-mine-private-v1; test ! -e .peer-link-pending; test ! -e .writer-link-pending"
        )
        file(
            c, REMOTE + "/compose.yml", (Path(__file__).parent / "compose.yml").read_text(encoding="utf-8")
        )
    command(
        new, "test -s secrets/app.local.env; cmp -s secrets/app.env secrets/app.local.env && exit 1; true"
    )
    command(old, "test -f secrets/migrate.env; test -f secrets/app.env")
    ensure_relay(new)
    port = command(new, 'source .env; echo "127.0.0.1:${DM_DB_PORT:-25432}"')
    provision_transport(new, old, new_ip, old_ip, replica_name, mapped=port)
    started = time.monotonic()
    try:
        command(new, "docker compose -f compose.yml -f peer.yml stop -t 15 app")
        command(old, "docker compose -f compose.yml stop -t 15 app")
        command(old, admin + shlex.quote("ALTER ROLE dm_game NOLOGIN"))
        command(
            old,
            admin
            + shlex.quote(
                "SELECT pg_terminate_backend(pid,5000) FROM pg_stat_activity WHERE usename='dm_game'"
            ),
        )
        if (
            command(
                old, psql + shlex.quote("SELECT count(*) FROM pg_stat_activity WHERE usename='dm_game'")
            )
            != "0"
        ):
            raise RuntimeError("Game connections still active on the source")
        lsn = command(old, psql + shlex.quote("SELECT pg_current_wal_flush_lsn()"))
        if not re.fullmatch(r"[0-9A-F]+/[0-9A-F]+", lsn):
            raise RuntimeError("Missing writer WAL position")
        applied = "SELECT pg_is_in_recovery() AND pg_last_wal_replay_lsn()>='" + lsn + "'::pg_lsn"
        command(
            new,
            f'for i in {{1..45}}; do if [[ "$({replica}{shlex.quote(applied)})" = t ]]; then exit 0; fi; sleep 1; done; exit 1',
        )
    except Exception:
        # Fencing has not begun, so both apps can safely return to the original writer.
        command(old, admin + shlex.quote("ALTER ROLE dm_game LOGIN"))
        command(old, "docker compose -f compose.yml up -d app")
        command(new, "docker compose -f compose.yml -f peer.yml up -d app")
        raise
    # A stopped writer with restart disabled stays fenced across a Docker daemon restart.
    command(
        old,
        """db=$(docker compose -f compose.yml ps -q db)
test -n "$db"
docker compose -f compose.yml --profile single-host-test stop -t 20 db guard
docker update --restart=no "$db" >/dev/null
test "$(docker inspect --format '{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' "$db")" = 'false no'
echo fenced-synthetic >MODE""",
    )
    retire_receiver(old)
    # No path below this point restarts the old primary. Its data directory is retained.
    command(
        new,
        """dc=(docker compose -f compose.yml -f peer.yml)
"${dc[@]}" exec -T --user postgres peer pg_ctl promote -w -t 60 -D /var/lib/postgresql/data
"""
        + replica
        + shlex.quote("ALTER SYSTEM SET synchronous_standby_names='ANY 1 (" + replica_name + ")'")
        + "\n"
        + replica
        + shlex.quote("SELECT pg_reload_conf()")
        + """
source .env
promoted=${DM_REPLICA_DIR:-peer}
[[ "$promoted" =~ ^[a-z0-9_-]+$ && "$promoted" != "${DM_WRITER_DIR:-db}" ]]
"${dc[@]}" stop -t 20 peer
"${dc[@]}" rm -f peer
test ! -e "data/$promoted/standby.signal"
sed '/^DM_WRITER_DIR=/d; /^DM_REPLICA_DIR=/d' .env >.env.new
printf 'DM_WRITER_DIR=%s\n' "$promoted" >>.env.new
mv .env.new .env
cp -p secrets/app.local.env secrets/app.env
systemctl disable --now dm-private-pg.socket dm-private-pg-master.service >/dev/null
# The new primary starts closed to gameplay until its independent standby is streaming.
docker compose -f compose.yml up -d db
for i in {1..60}; do docker compose -f compose.yml exec -T db pg_isready -q -U postgres -d deepmine && break; sleep 1; done
test "$(docker compose -f compose.yml exec -T db psql -XAt -U postgres -d deepmine -c 'SELECT NOT pg_is_in_recovery()')" = t
install -d -m 0700 link
history=$(mktemp -d link/quorum-history-XXXXXXXX)
for member in link/registered-*; do if [[ -f "$member" ]]; then mv "$member" "$history/"; fi; done
echo writer-synthetic >MODE""",
    )
    fresh = "standby-" + secrets.token_hex(6)
    command(
        old,
        f'dir=data/{fresh}; mkdir -m 0700 "$dir"\n'
        + """
sed '/^DM_REPLICA_DIR=/d' .env >.env.new
printf 'DM_REPLICA_DIR=%s\n' "${dir#data/}" >>.env.new
mv .env.new .env""",
    )
    # The new writer's app must already be listening for the shared readiness check in configure().
    command(new, admin + shlex.quote("ALTER ROLE dm_game LOGIN"))
    command(new, "docker compose -f compose.yml up -d app web")
    configure(new, old, new_ip, old_ip, replica_name)
    current = command(new, psql + shlex.quote("SELECT pg_current_wal_flush_lsn()"))
    print(
        "PASS new physical primary with an independent synchronous standby; original writer remains fenced;",
        lsn,
        "->",
        current,
        round(time.monotonic() - started, 1),
        "s",
        flush=True,
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for flag in (
        "writer",
        "candidate",
        "writer-known-hosts",
        "candidate-known-hosts",
        "identity",
        "replica-name",
    ):
        p.add_argument("--" + flag, required=True)
    a = p.parse_args()
    with ExitStack() as stack:
        old = connect(stack, a.writer, a.identity, a.writer_known_hosts)
        new = connect(stack, a.candidate, a.identity, a.candidate_known_hosts)
        switchover(old, new, a.writer, a.candidate, a.replica_name)
