"""Exercise two synthetic origins through pinned administrative SSH sessions."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import select
import socketserver
import subprocess
import threading

import paramiko
from peer import command, connect


class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        local = self.request
        try:
            channel = self.server.client.get_transport().open_channel(
                "direct-tcpip", ("127.0.0.1", self.server.destination), local.getpeername(), timeout=15
            )
            with channel:
                while True:
                    readable, _, _ = select.select([local, channel], [], [], 120)
                    if not readable:
                        return
                    for source in readable:
                        data = source.recv(65536)
                        if not data:
                            return
                        (channel if source is local else local).sendall(data)
        except (OSError, EOFError, paramiko.SSHException):
            return


class Forward(socketserver.ThreadingTCPServer):
    daemon_threads = True


def forwarded(stack, client):
    mapped = command(client, "docker compose -f compose.yml port web 8443")
    port = re.fullmatch(r"127\.0\.0\.1:([0-9]{1,5})", mapped)
    if not port:
        raise ValueError("Synthetic origin must listen on loopback")
    listener = stack.enter_context(Forward(("127.0.0.1", 0), Relay))
    listener.destination = int(port[1])
    listener.client = client
    threading.Thread(target=listener.serve_forever, daemon=True).start()
    stack.callback(listener.shutdown)
    return str(listener.server_address[1])


def exercise(
    first,
    second,
    ca,
    previous=None,
    save=None,
    resume=None,
    load_players=None,
    load_seconds=30,
    group_size=1,
    write_probe=False,
):
    if previous and not re.fullmatch(r"deep-mine:private-[0-9a-f]{12}", previous):
        raise ValueError("Invalid previous release tag")
    for client in (first, second):
        command(
            client,
            'test -f .deep-mine-private-v1; case "$(cat MODE)" in writer-synthetic|peer-synthetic) ;; *) exit 1;; esac',
        )
    if command(first, "cat cluster.id") != command(second, "cat cluster.id"):
        raise ValueError("Different synthetic rehearsals")
    if save and Path(save).exists():
        raise ValueError("Choose a new synthetic checkpoint file")
    with ExitStack() as stack:
        ports = [forwarded(stack, c) for c in (first, second)]
        opts = {k: v for k, v in os.environ.items() if not k.startswith("DM_TEST_")}
        opts.update(
            DM_TEST_CA=str(ca),
            DM_TEST_BROWSER="1",
            DM_TEST_CONTROL="stdio",
            DM_TEST_DRAIN_HOST=first.get_transport().getpeername()[0],
            DM_TEST_KEEP_ROOM="1",
        )
        if previous:
            opts["DM_TEST_PREVIOUS_IMAGE"] = previous
        if save:
            opts["DM_TEST_SAVE_CHECKPOINT"] = str(save)
        if resume:
            opts["DM_TEST_RESUME_CHECKPOINT"] = str(resume)
            if write_probe:
                opts["DM_TEST_RETURN_WRITE"] = "1"
        if load_players:
            opts.update(
                DM_TEST_LOAD_ONLY="1",
                DM_TEST_PLAYERS=str(load_players),
                DM_TEST_SECONDS=str(load_seconds),
                DM_TEST_GROUP_SIZE=str(group_size),
            )
        script = Path(__file__).resolve().parents[2] / "server/tests/private-origins.mjs"
        node = subprocess.Popen(
            ["node", str(script), *ports],
            env=opts,
            text=True,
            encoding="utf-8",
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        prefix = 'set -- -f compose.yml; if test "$(cat MODE)" = peer-synthetic; then set -- "$@" -f peer.yml; fi; '
        start = 'docker compose "$@" up -d --wait --wait-timeout 80 app'
        restore = False
        try:
            for line in node.stdout:
                if not line.startswith('{"control":'):
                    print(line.rstrip(), flush=True)
                    continue
                action = json.loads(line)["control"]
                if action == "stop":
                    restore = True
                    command(first, prefix + 'docker compose "$@" stop -t 15 app')
                elif action == "previous" and previous and restore:
                    command(first, prefix + "GAME_IMAGE=" + previous + " " + start)
                elif action == "current" and restore:
                    command(first, prefix + start)
                    restore = False
                else:
                    raise ValueError("Unexpected rehearsal control")
                node.stdin.write("ok\n")
                node.stdin.flush()
            if node.wait() != 0:
                raise RuntimeError("Private browser or protocol acceptance failed")
        finally:
            if node.poll() is None:
                node.kill()
                node.wait()
            node.stdin.close()
            node.stdout.close()
            if restore:
                command(first, prefix + start)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for flag in ("first", "second", "first-known-hosts", "second-known-hosts", "identity", "ca"):
        p.add_argument("--" + flag, required=True)
    for flag in ("previous", "save", "resume"):
        p.add_argument("--" + flag)
    p.add_argument("--load-players", type=int)
    p.add_argument("--load-seconds", type=int, default=30)
    p.add_argument("--group-size", type=int, default=1)
    a = p.parse_args()
    with ExitStack() as stack:
        first = connect(stack, a.first, a.identity, a.first_known_hosts)
        second = connect(stack, a.second, a.identity, a.second_known_hosts)
        exercise(
            first, second, a.ca, a.previous, a.save, a.resume, a.load_players, a.load_seconds, a.group_size
        )
