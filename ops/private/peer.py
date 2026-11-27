"""Connect two staged synthetic origins to one writer. No public entry point is modified."""

import argparse
from contextlib import ExitStack
from ipaddress import IPv4Address
from pathlib import Path
import re
import secrets
import shlex
import time

import paramiko
from stage import REMOTE, run


def connect(stack, host, key, known_hosts):
    client = stack.enter_context(paramiko.SSHClient())
    client.load_host_keys(known_hosts)
    client.connect(
        host,
        username="root",
        key_filename=key,
        allow_agent=False,
        look_for_keys=False,
        timeout=20,
        banner_timeout=20,
        auth_timeout=20,
    )
    client.get_transport().set_keepalive(15)
    return client


def command(client, script):
    return run(
        client,
        "bash --noprofile --norc -euo pipefail -c " + shlex.quote("cd " + REMOTE + "\n" + script),
    ).strip()


def file(client, path, contents):
    # Replace the file in its own directory so a reader sees either complete version.
    with client.open_sftp() as sftp:
        import uuid

        tmp = path.rsplit("/", 1)[0] + "/.upload-" + uuid.uuid4().hex
        with sftp.open(tmp, "wx") as f:
            sftp.chmod(tmp, 0o600)
            f.write(contents)
        sftp.posix_rename(tmp, path)


def ensure_relay(writer):
    command(
        writer,
        """if ! test -x /usr/bin/nc; then
  changes=$(LC_ALL=C apt-get -s --no-install-recommends install netcat-openbsd)
  if grep -Eq '^Remv |^Inst ' <<<"$changes"; then
    problematic=$(awk '/^Remv / || ($1=="Inst" && $2!="netcat-openbsd"){print $2}' <<<"$changes")
    test -z "$problematic" || { echo "Unexpected package transaction"; exit 1; }
  fi
  DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends install netcat-openbsd
fi
test -x /usr/bin/nc""",
    )


def provision_transport(writer, peer, upstream, peer_address, name, mapped=None):
    upstream, peer_address = str(IPv4Address(upstream)), str(IPv4Address(peer_address))
    if upstream == peer_address or not re.fullmatch(r"[a-z][a-z0-9_]{0,30}", name) or name == "local_guard":
        raise ValueError("Select distinct hosts and a unique replication name")
    hostkey = writer.get_transport().get_remote_server_key()
    pub = command(
        peer,
        """umask 077
install -d -m 0700 link
test -e link/id || ssh-keygen -q -t ed25519 -N '' -C deep-mine-private -f link/id
cat link/id.pub""",
    ).split()
    if len(pub) < 2 or not re.fullmatch(r"[A-Za-z0-9+/=]+", pub[1]) or pub[0] != "ssh-ed25519":
        raise ValueError("Invalid peer link public key")
    command(
        writer,
        """umask 077
if ! test -f .link-user-owned; then
  ! getent passwd dmprivlink >/dev/null || { echo 'Existing system user'; exit 1; }
  ! test -e /var/lib/dmprivlink
  useradd --system --create-home --home-dir /var/lib/dmprivlink --shell /bin/sh dmprivlink
  touch .link-user-owned
fi
test "$(getent passwd dmprivlink | cut -d: -f6)" = /var/lib/dmprivlink
install -d -o root -g root -m 0755 /var/lib/dmprivlink /var/lib/dmprivlink/.ssh
install -d -m 0700 link/peers""",
    )
    if mapped is None:
        mapped = command(writer, "docker compose -f compose.yml port db 5432")
    match = re.fullmatch(r"127\.0\.0\.1:([0-9]{1,5})", mapped)
    if not match or not 1024 < int(match[1]) <= 65535:
        raise ValueError("Expected a private loopback port for the writer")
    authorized = f'from="{peer_address}",restrict,command="/usr/bin/nc 127.0.0.1 {match[1]}" {pub[0]} {pub[1]} dm-{name}\n'
    command(
        writer,
        f"""umask 077
exec 9>link/keys.lock; flock -w 10 9
publine={shlex.quote(authorized.strip())}
if test -f link/peers/{name}; then test "$(cat link/peers/{name})" = "$publine"; fi
printf '%s\n' "$publine" >link/peers/.new-key
mv link/peers/.new-key link/peers/{name}
cat link/peers/* >link/authorized
install -o root -g root -m 0644 link/authorized /var/lib/dmprivlink/.ssh/.keys-next
mv /var/lib/dmprivlink/.ssh/.keys-next /var/lib/dmprivlink/.ssh/authorized_keys""",
    )
    file(
        peer,
        REMOTE + "/link/known_hosts",
        f"dm-private-writer {hostkey.get_name()} {hostkey.get_base64()}\n",
    )
    pinned = f"-F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlias=dm-private-writer -o UserKnownHostsFile={REMOTE}/link/known_hosts -o IdentitiesOnly=yes -i {REMOTE}/link/id"
    common = pinned + " -S /run/dm-private-pg/master"
    # A physical backup can fill the TCP window. Keep WAL off the interactive database transport.
    file(
        peer,
        REMOTE + "/link/stream.sh",
        f"""#!/bin/sh
set -eu
case "$1" in
  *-10.246.233.6:*) ;;
  *-10.246.233.3:*|*-10.246.233.7:*)
    test -S /run/dm-private-pg/master
    for slot in 1 2 3 4 5 6 7 8; do
      exec 9<{REMOTE}/link/slot-$slot
      if flock -n -x 9; then
        /usr/bin/ssh {common} -T -o ProxyCommand=/bin/false dmprivlink@{upstream} database
        exit 0
      fi
    done ;;
  *) exit 1 ;;
esac
# Reserve the multiplexed connection for eight interactive sessions. Additional
# pooled connections and replication use the same restricted key on their own TCP stream.
exec /usr/bin/ssh {pinned} -C -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o ConnectTimeout=10 -T dmprivlink@{upstream} database
""",
    )
    units = {
        "dm-private-pg-master.service": f"""[Unit]
Description=Deep Mine synthetic database SSH transport
After=network-online.target docker.service
Wants=network-online.target
[Service]
RuntimeDirectory=dm-private-pg
RuntimeDirectoryMode=0700
ExecStart=/usr/bin/ssh {common} -o Compression=yes -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o ConnectTimeout=10 -M -N dmprivlink@{upstream}
Restart=always
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
[Install]
WantedBy=multi-user.target
""",
        "dm-private-pg.socket": """[Unit]
Description=Deep Mine synthetic database bridge listener
DefaultDependencies=no
After=docker.service dm-private-pg-master.service
Requires=docker.service
Wants=dm-private-pg-master.service
Conflicts=shutdown.target
Before=shutdown.target
[Socket]
ListenStream=10.246.233.1:26431
FreeBind=true
Accept=yes
MaxConnections=96
[Install]
WantedBy=multi-user.target
""",
        "dm-private-pg@.service": f"""[Unit]
Description=Deep Mine private database stream
After=dm-private-pg-master.service
[Service]
ExecStart=/bin/sh {REMOTE}/link/stream.sh %i
StandardInput=socket
StandardOutput=inherit
StandardError=journal
NoNewPrivileges=yes
ProtectSystem=strict
""",
    }
    for unit, contents in units.items():
        file(peer, REMOTE + "/link/" + unit, contents)
    command(
        peer,
        """umask 077
for slot in {1..8}; do touch "link/slot-$slot"; done
for f in link/dm-private-pg*; do
  dest=/etc/systemd/system/${f##*/}
  if test -e "$dest" && ! test -f link/.units-owned; then echo "Unit already exists"; exit 1; fi
done
for f in link/dm-private-pg*; do install -m 0644 "$f" /etc/systemd/system/; done
touch link/.units-owned
systemctl daemon-reload
if command -v ufw >/dev/null && LC_ALL=C ufw status | grep -q '^Status: active'; then
  bridge=$(ip -o -4 addr show | awk '$4=="10.246.233.1/28" {print $2}')
  [[ "$bridge" =~ ^br-[0-9a-f]{12}$ ]]
  ufw allow in on "$bridge" from 10.246.233.0/28 to 10.246.233.1 port 26431 proto tcp comment 'Deep Mine private database'
fi
systemctl enable dm-private-pg-master.service dm-private-pg.socket >/dev/null
systemctl restart dm-private-pg-master.service dm-private-pg.socket
for i in {1..30}; do test -S /run/dm-private-pg/master && break; sleep 1; done
test -S /run/dm-private-pg/master""",
    )


def configure(writer, peer, upstream, peer_address, name):
    upstream, peer_address = str(IPv4Address(upstream)), str(IPv4Address(peer_address))
    if upstream == peer_address or not re.fullmatch(r"[a-z][a-z0-9_]{0,30}", name) or name == "local_guard":
        raise ValueError("Select distinct hosts and a unique replication name")
    source = command(writer, "test -f .deep-mine-private-v1; cat cluster.id MODE").splitlines()
    other = command(peer, "test -f .deep-mine-private-v1; cat cluster.id MODE").splitlines()
    if len(source) != 2 or len(other) != 2 or source[0] != other[0]:
        raise ValueError("Origins do not belong to the same synthetic rehearsal")
    if source[1] not in ("single-host-synthetic", "writer-synthetic") or other[1] not in (
        "single-host-synthetic",
        "peer-synthetic",
        "fenced-synthetic",
    ):
        raise ValueError("Incompatible database role")
    system_sql = "SELECT system_identifier FROM pg_control_system()"
    writer_id = command(
        writer,
        "docker compose -f compose.yml exec -T db psql -XAt -U postgres -d deepmine -c "
        + shlex.quote(system_sql),
    )
    if not writer_id.isdigit():
        raise ValueError("Cannot identify the synthetic PostgreSQL cluster")
    previous_id = command(peer, "if test -e link/writer.id; then cat link/writer.id; fi")
    if previous_id and previous_id != writer_id:
        raise ValueError("Peer already belongs to a different PostgreSQL writer")
    if other[1] == "peer-synthetic":
        hostkey = writer.get_transport().get_remote_server_key()
        pin = f"dm-private-writer {hostkey.get_name()} {hostkey.get_base64()}"
        current_name = command(peer, "awk '$1==\"DM_PG_NAME:\"{print $2}' peer.yml")
        if command(peer, "cat link/known_hosts") != pin or current_name != name:
            # Rebuild from the current timeline. Preserve the former data directory for inspection.
            directory = "standby-" + secrets.token_hex(6)
            command(
                peer,
                f"""docker compose -f compose.yml -f peer.yml stop -t 15 app peer
systemctl stop dm-private-pg.socket dm-private-pg-master.service
sed '/^DM_REPLICA_DIR=/d' .env >.env.new
printf 'DM_REPLICA_DIR=%s\n' {directory} >>.env.new
mv .env.new .env""",
            )
    command(
        writer,
        """psql=(docker compose -f compose.yml exec -T db psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c)
if [[ "$("${psql[@]}" "SELECT pg_size_bytes(current_setting('wal_keep_size')) < 134217728")" = t ]]; then
  test "$(df -Pm data | awk 'END {print $4}')" -gt 512
  "${psql[@]}" "ALTER SYSTEM SET wal_keep_size='128MB'"
  "${psql[@]}" 'SELECT pg_reload_conf()' >/dev/null
fi""",
    )
    ensure_relay(writer)
    command(
        peer,
        f'if test -e .peer-link-pending; then test "$(cat .peer-link-pending)" = {writer_id}; else echo {writer_id} >.peer-link-pending; fi',
    )
    provision_transport(writer, peer, upstream, peer_address, name)
    overlay = (Path(__file__).parent / "peer.yml").read_text(encoding="utf-8").replace("REPLICA_NAME", name)
    file(peer, REMOTE + "/peer.yml", overlay)
    file(peer, REMOTE + "/standby.sh", (Path(__file__).parent / "standby.sh").read_text(encoding="utf-8"))
    command(
        peer,
        """chmod 0644 standby.sh
source .env
replica=${DM_REPLICA_DIR:-peer}
[[ "$replica" =~ ^[a-z0-9_-]+$ && "$replica" != "${DM_WRITER_DIR:-db}" ]]
pguid=$(stat -c %u data/db)
install -d -m 0700 "data/$replica"
chown "$pguid:$pguid" "data/$replica"
docker compose -f compose.yml -f peer.yml up -d peer""",
    )
    finish_replica(writer, peer, name, writer_id)


def finish_replica(writer, peer, name, writer_id):
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,30}", name) or not writer_id.isdigit():
        raise ValueError("Invalid standby identity")
    if command(peer, "cat .peer-link-pending") != writer_id:
        raise ValueError("No matching peer installation in progress")
    system_sql = "SELECT system_identifier FROM pg_control_system()"
    standby = "docker compose -f compose.yml -f peer.yml exec -T peer "
    # The initial physical copy can take several minutes over a cross-region link.
    deadline = time.monotonic() + 1800
    while (
        command(peer, "if " + standby + "pg_isready -q -U postgres -d deepmine; then echo ready; fi")
        != "ready"
    ):
        if time.monotonic() >= deadline:
            raise TimeoutError(
                "Standby base backup has not finished. Check pg_stat_progress_basebackup on the writer."
            )
        time.sleep(4)
    if command(peer, standby + "psql -XAt -U postgres -d deepmine -c 'SELECT pg_is_in_recovery()'") != "t":
        raise ValueError("Expected a physical standby")
    replsql = (
        f"SELECT count(*) FROM pg_stat_replication WHERE application_name='{name}' AND state='streaming'"
    )
    psql = (
        "docker compose -f compose.yml exec -T db psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c "
    )
    command(
        writer,
        f"""for i in {{1..90}}; do test "$({psql}{shlex.quote(replsql)})" = 1 && break; sleep 1; done
test "$({psql}{shlex.quote(replsql)})" = 1""",
    )
    peer_id = command(
        peer,
        "docker compose -f compose.yml -f peer.yml exec -T peer psql -XAt -U postgres -d deepmine -c "
        + shlex.quote(system_sql),
    )
    if peer_id != writer_id:
        raise ValueError("The streaming standby has a different database system identifier")
    file(peer, REMOTE + "/link/writer.id", writer_id + "\n")
    file(writer, REMOTE + "/link/registered-" + name, name + "\n")
    command(
        writer,
        """exec 9>link/sync.lock; flock -w 10 9
touch .writer-link-pending
names=$(cat link/registered-* | sort -u | paste -sd, -)
[[ "$names" =~ ^[a-z0-9_]+(,[a-z0-9_]+)*$ ]]
psql_cmd=(docker compose -f compose.yml exec -T db psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c)
"${psql_cmd[@]}" "ALTER SYSTEM SET synchronous_standby_names='ANY 1 ($names)'"
"${psql_cmd[@]}" 'SELECT pg_reload_conf()' >/dev/null
echo writer-synthetic >MODE""",
    )
    command(
        peer,
        """test -s secrets/app.env
if ! test -f secrets/app.local.env; then cp -p secrets/app.env secrets/app.local.env; fi
grep -q '@db:5432/deepmine$' secrets/app.local.env
umask 077
sed 's|@db:5432/deepmine$|@10.246.233.1:26431/deepmine|' secrets/app.local.env >secrets/app.env.new
mv secrets/app.env.new secrets/app.env
docker compose -f compose.yml -f peer.yml up -d --wait --wait-timeout 90 app web
docker compose -f compose.yml --profile single-host-test stop guard db
echo peer-synthetic >MODE""",
    )
    ready = """curl -fsS --noproxy '*' --max-time 5 --cacert secrets/tls/ca.pem \
--resolve "deep-mine.pontes.uk:$port:127.0.0.1" "https://deep-mine.pontes.uk:$port/ready" """
    for origin in (writer, peer):
        command(
            origin,
            f"source .env; port=${{DM_HTTPS_PORT:-19443}}; for i in {{1..30}}; do {ready} >/dev/null && exit 0; sleep 1; done; exit 1",
        )
    command(peer, "rm -f -- .peer-link-pending")
    command(writer, "rm -f -- .writer-link-pending")
    print(
        command(
            writer,
            psql
            + shlex.quote("SELECT application_name,state,sync_state FROM pg_stat_replication ORDER BY 1"),
        )
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for side in ("writer", "peer"):
        parser.add_argument("--" + side, required=True, type=IPv4Address)
        parser.add_argument("--" + side + "-known-hosts", required=True)
    parser.add_argument("--identity", required=True)
    parser.add_argument("--name", required=True)
    args = parser.parse_args()
    if (
        args.writer == args.peer
        or not re.fullmatch(r"[a-z][a-z0-9_]{0,30}", args.name)
        or args.name == "local_guard"
    ):
        parser.error("Two different hosts and a unique replica name are required")
    with ExitStack() as stack:
        writer = connect(stack, str(args.writer), args.identity, args.writer_known_hosts)
        peer = connect(stack, str(args.peer), args.identity, args.peer_known_hosts)
        configure(writer, peer, str(args.writer), str(args.peer), args.name)
