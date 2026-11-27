"""Rehearse recovery of synthetic accounts and a live room outside the source VPS."""

import argparse
from contextlib import ExitStack
import hashlib
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import time

from peer import command, connect
from stage import private_dir, REMOTE

TABLES = ('"User"', "dm_sessions", "dm_rooms", "dm_blocks", "dm_drops")
KEYS = ("id", "id", "id", "room,x,y", "id")
PG = "postgres:16-alpine"


def docker(*args, **kwargs):
    return subprocess.run(["docker", *args], check=True, stdout=subprocess.PIPE, **kwargs).stdout


def fingerprint(with_events=False):
    clauses = []
    tables = list(zip(TABLES, KEYS))
    if with_events:
        tables.append(("dm_room_events", "id"))
    for table, keys in tables:
        clauses.append(f"""SELECT '{table}', count(*),
        md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY {keys}),'')) FROM {table} t""")
    return " UNION ALL ".join(clauses)


def verify(host, identity, known_hosts, output, client=None):
    private_dir(output)
    basename = "synthetic-" + secrets.token_hex(8) + ".dump"
    target = output / basename
    with ExitStack() as stack:
        if client is None:
            client = connect(stack, host, identity, known_hosts)
        mode = command(client, "cat MODE")
        if mode not in ("single-host-synthetic", "writer-synthetic"):
            raise RuntimeError("Not a synthetic PostgreSQL writer")
        source = "docker compose -f compose.yml exec -T db "
        sql = source + "psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d deepmine -c "
        safe = """SELECT NOT EXISTS (SELECT FROM "User" WHERE email NOT LIKE '%@example.invalid')
          AND EXISTS (SELECT FROM dm_sessions WHERE room IS NOT NULL AND (state->>'gold')::int > 0)
          AND EXISTS (SELECT FROM dm_blocks WHERE hp=0)"""
        if command(client, sql + shlex.quote(safe)) != "t":
            raise RuntimeError("Expected only synthetic accounts and a populated game checkpoint")
        has_events = (
            command(client, sql + shlex.quote("SELECT to_regclass('dm_room_events') IS NOT NULL")) == "t"
        )
        comparison = fingerprint(has_events)
        before = command(client, sql + shlex.quote(comparison))
        path = REMOTE + "/backups/" + basename
        digest = command(
            client,
            "umask 077; install -d -m 0700 backups; "
            + source
            + "pg_dump -U postgres -d deepmine --no-owner --no-acl -Fc >"
            + path
            + "; sha256sum "
            + path,
        ).split()[0]
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise RuntimeError("Missing source archive digest")
        with client.open_sftp() as sftp:
            sftp.get(path, str(target))
        target.chmod(0o600)
    with target.open("rb") as handle:
        if hashlib.file_digest(handle, "sha256").hexdigest() != digest:
            raise RuntimeError("External archive checksum mismatch")
    image = docker("image", "inspect", "--format", "{{.Id}}", PG).decode().strip()
    cid = (
        docker(
            "run",
            "-d",
            "--network",
            "none",
            "--memory",
            "384m",
            "--tmpfs",
            "/var/lib/postgresql/data:rw,size=220m",
            "-e",
            "POSTGRES_HOST_AUTH_METHOD=trust",
            "-e",
            "POSTGRES_DB=deepmine",
            image,
        )
        .decode()
        .strip()
    )
    try:
        for _ in range(60):
            probe = subprocess.run(
                [
                    "docker",
                    "exec",
                    cid,
                    "sh",
                    "-ec",
                    'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres -d deepmine',
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if probe.returncode == 0:
                break
            time.sleep(1)
        with target.open("rb") as handle:
            docker(
                "exec",
                "-i",
                cid,
                "pg_restore",
                "--exit-on-error",
                "--no-owner",
                "--no-acl",
                "-U",
                "postgres",
                "-d",
                "deepmine",
                stdin=handle,
            )
        after = (
            docker(
                "exec",
                cid,
                "psql",
                "-XAtq",
                "-v",
                "ON_ERROR_STOP=1",
                "-U",
                "postgres",
                "-d",
                "deepmine",
                "-c",
                comparison,
            )
            .decode()
            .strip()
        )
        if before != after:
            raise RuntimeError("External restore differs from the source checkpoint")
        print(
            "PASS external restore",
            basename,
            " ".join("|".join(line.split("|")[:2]) for line in after.splitlines()),
        )
    finally:
        docker("rm", "-fv", cid)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for flag in ("host", "identity", "known-hosts"):
        p.add_argument("--" + flag, required=True)
    p.add_argument("--output", type=Path, required=True)
    a = p.parse_args()
    verify(a.host, a.identity, a.known_hosts, a.output)
