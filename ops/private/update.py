"""Update an existing rehearsal from two docker-save archives using content-addressed layer reuse."""

import argparse
from contextlib import ExitStack
import hashlib
from pathlib import Path
import re
import secrets
import tarfile
import tempfile

from peer import command, connect, file
from stage import REMOTE, release_ids


def delta(old, new, output):
    with tarfile.open(old) as base, tarfile.open(new) as release, tarfile.open(output, "w:gz") as patch:
        cached = set(base.getnames())
        wanted = []
        for member in release:
            if not member.isfile():
                continue
            blob = re.fullmatch(r"blobs/sha256/[a-f0-9]{64}", member.name)
            if not blob and member.name not in (
                "index.json",
                "manifest.json",
                "oci-layout",
                "repositories",
            ):
                raise ValueError("Expected a Docker OCI image archive")
            wanted.append(member.name)
            if not blob or member.name not in cached:
                patch.addfile(member, release.extractfile(member))
        from io import BytesIO

        raw = ("\n".join(wanted) + "\n").encode()
        listing = tarfile.TarInfo(".deep-mine-members")
        listing.mode = 0o600
        listing.size = len(raw)
        patch.addfile(listing, BytesIO(raw))


def upload(client, base_ids, new_ids, bundle):
    command(
        client,
        'test -f .deep-mine-private-v1; case "$(cat MODE)" in single-host-synthetic|writer-synthetic|peer-synthetic) ;; *) exit 1;; esac',
    )
    expected = new_ids[0]
    tag = "deep-mine:private-" + expected[7:19]
    match = "|".join(new_ids)
    probe = f"""case "$(docker image inspect --format '{{{{.Id}}}}' {tag} 2>/dev/null || true)" in {match}) echo present;; esac"""
    if command(client, probe) == "present":
        return
    part = REMOTE + "/releases/delta-" + secrets.token_hex(8) + ".tar.gz"
    with bundle.open("rb") as f:
        checksum = hashlib.file_digest(f, "sha256").hexdigest()
    with client.open_sftp() as sftp:
        sftp.get_channel().settimeout(90)
        sftp.put(str(bundle), part)
        sftp.chmod(part, 0o600)
    candidates = " ".join("releases/game-" + i[7:19] + ".tar.gz" for i in base_ids)
    cmd = f"""umask 077; exec 9>prepare.lock; flock -w 30 9
temp=$(mktemp -d ./releases/image-XXXXXXXX)
trap 'rm -f -- {part}; rm -rf -- "$temp"' EXIT
echo '{checksum}  {part}' | sha256sum -c --status
base=''
for candidate in {candidates}; do if test -s "$candidate"; then base=$candidate; break; fi; done
test -n "$base"
tar --no-same-owner -xzf "$base" -C "$temp"
tar --no-same-owner -xzf {part} -C "$temp"
archive=releases/game-{expected[7:19]}.tar.gz
tar -czf "$temp/release.tar.gz" -C "$temp" --verbatim-files-from -T "$temp/.deep-mine-members"
docker load -i "$temp/release.tar.gz" >/dev/null
case "$(docker image inspect --format '{{{{.Id}}}}' deep-mine:lb-final)" in {match}) ;; *) echo 'Docker image digest mismatch'; exit 1;; esac
test "$(docker image inspect --format '{{{{.Os}}}}/{{{{.Architecture}}}}' deep-mine:lb-final)" = linux/amd64
docker tag deep-mine:lb-final {tag}
mv "$temp/release.tar.gz" "$archive"
sha256sum "$archive" >"$archive.sha256" """
    command(client, cmd)


def activate(client, config_id, accepted=()):
    digests = list(dict.fromkeys((config_id, *accepted)))
    if not all(re.fullmatch(r"sha256:[0-9a-f]{64}", digest) for digest in digests):
        raise ValueError("Invalid image config digest")
    script = (Path(__file__).parent / "update.sh").read_text(encoding="utf-8")
    file(
        client,
        REMOTE + "/nginx.candidate",
        (Path(__file__).parent / "nginx.conf").read_text(encoding="utf-8"),
    )
    file(client, REMOTE + "/update.sh", script)
    print(command(client, "bash update.sh " + " ".join(digests) + " </dev/null"), flush=True)
    actual = command(
        client, "docker inspect --format '{{.Image}}' \"$(docker compose -f compose.yml ps -q app)\""
    )
    if actual not in digests:
        raise RuntimeError("Running game container does not match the requested image")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for arg in ("host", "known-hosts", "identity"):
        p.add_argument("--" + arg, required=True)
    for arg in ("base", "release"):
        p.add_argument("--" + arg, type=Path, required=True)
    a = p.parse_args()
    _, old_ids = release_ids(a.base)
    config_id, new_ids = release_ids(a.release)
    with ExitStack() as stack, tempfile.TemporaryDirectory(prefix="deep-mine-layers-") as td:
        client = connect(stack, a.host, a.identity, a.known_hosts)
        bundle = Path(td) / "layers.tar.gz"
        delta(a.base, a.release, bundle)
        upload(client, old_ids, new_ids, bundle)
        activate(client, config_id, new_ids)
