"""Rehearse returning the game and its single writer to Edu on the synthetic cluster."""

import argparse
from contextlib import ExitStack
import time

from acceptance import exercise
from peer import command, configure, connect
from switchover import switchover


def status(client):
    return command(
        client,
        """source .env
port=${DM_HTTPS_PORT:-19443}
curl --noproxy '*' --max-time 6 --silent --show-error -o /dev/null -w '%{http_code}' \
 --cacert secrets/tls/ca.pem --resolve "deep-mine.pontes.uk:$port:127.0.0.1" "https://deep-mine.pontes.uk:$port/ready" """,
    )


def exercise_return(first, second, edu, first_ip, second_ip, edu_ip, ca, checkpoint):
    for host, mode in ((first, "peer-synthetic"), (second, "writer-synthetic"), (edu, "peer-synthetic")):
        if command(host, "test -f .deep-mine-private-v1; cat MODE") != mode or status(host) != "200":
            raise ValueError("Expected three healthy private origins, with FKB2 as writer")
        if command(host, "cat cluster.id") != command(edu, "cat cluster.id"):
            raise ValueError("Origins belong to different rehearsals")
    exercise(first, edu, ca, resume=checkpoint)
    overlay = "docker compose -f compose.yml -f peer.yml "
    original_name = command(first, overlay + "exec -T peer printenv DM_PG_NAME")
    # FKB1 must not accept sessions or participate in a conflicting database quorum.
    command(
        first,
        overlay + "stop -t 15 app peer; systemctl stop dm-private-pg.socket dm-private-pg-master.service",
    )
    try:
        switchover(second, edu, second_ip, edu_ip, "fkb2_return")
    except Exception:
        if (
            command(second, "cat MODE") == "writer-synthetic"
            and command(edu, "cat MODE") == "peer-synthetic"
        ):
            configure(second, first, second_ip, first_ip, original_name)
        raise
    try:
        command(second, overlay + "stop -t 15 app")
        start = time.monotonic()
        codes = [status(host) for host in (first, second, edu)]
        if codes[0] not in ("502", "503") or codes[1] not in ("502", "503") or codes[2] != "200":
            raise RuntimeError("Unexpected admission status " + str(codes))
        exercise(edu, edu, ca, resume=checkpoint, write_probe=True)
        print(
            "PASS both FKB game processes down, Edu serves the same saved game using its promoted writer",
            codes,
            round(time.monotonic() - start, 1),
            "s",
            flush=True,
        )
    finally:
        command(second, overlay + "up -d --wait --wait-timeout 90 app")
        configure(edu, first, edu_ip, first_ip, "fkb1_return")
    if [status(host) for host in (first, second, edu)] != ["200"] * 3:
        raise RuntimeError("The three private origins did not return to service")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for flag in (
        "fkb1",
        "fkb2",
        "edu",
        "fkb1-known-hosts",
        "fkb2-known-hosts",
        "edu-known-hosts",
        "identity",
        "ca",
        "checkpoint",
    ):
        p.add_argument("--" + flag, required=True)
    args = p.parse_args()
    with ExitStack() as stack:
        clients = [
            connect(stack, getattr(args, k), args.identity, getattr(args, k + "_known_hosts"))
            for k in ("fkb1", "fkb2", "edu")
        ]
        exercise_return(*clients, args.fkb1, args.fkb2, args.edu, args.ca, args.checkpoint)
