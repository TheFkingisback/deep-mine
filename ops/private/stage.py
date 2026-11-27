"""Stage the synthetic game over an operator's authenticated, pinned SSH connection."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tarfile
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
import paramiko

HOSTNAME = "deep-mine.pontes.uk"
REMOTE = "/opt/deep-mine-private"
SOURCE = Path(__file__).resolve().parent


def private_dir(path):
    if path.exists():
        return
    path.mkdir(mode=0o700, parents=True)
    if os.name == "nt":
        import csv

        identity = next(
            csv.reader(
                [subprocess.check_output(["whoami", "/user", "/fo", "csv", "/nh"], text=True).strip()]
            )
        )[1]
        subprocess.run(
            [
                "icacls",
                str(path),
                "/inheritance:r",
                "/grant:r",
                f"*{identity}:(OI)(CI)F",
                "*S-1-5-18:(OI)(CI)F",
            ],
            check=True,
            stdout=subprocess.DEVNULL,
        )


def pem(key):
    return key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )


def certificate(name, key, issuer=None, signer=None):
    now = datetime.now(timezone.utc)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    ca = issuer is None
    b = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject if ca else issuer.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=365 if ca else 90))
        .add_extension(x509.BasicConstraints(ca=ca, path_length=0 if ca else None), critical=True)
    )
    if not ca:
        b = b.add_extension(
            x509.SubjectAlternativeName([x509.DNSName(name)]), critical=False
        ).add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
    return b.sign(signer or key, hashes.SHA256())


def materials(path):
    private_dir(path)
    store = path / "synthetic.json"
    if not store.exists():
        authority = ec.generate_private_key(ec.SECP256R1())
        cert = certificate("Deep Mine private rehearsal CA", authority)
        new = {k: secrets.token_hex(32) for k in ("admin", "app", "repl", "jwt")}
        new.update(
            ca_key=pem(authority).decode(), ca=cert.public_bytes(serialization.Encoding.PEM).decode()
        )
        with store.open("x", encoding="utf-8") as f:
            json.dump(new, f)
        store.chmod(0o600)
    data = json.loads(store.read_text(encoding="utf-8"))
    (path / "ca.pem").write_text(data["ca"], encoding="ascii")
    return data


def config(data, image_id):
    key = ec.generate_private_key(ec.SECP256R1())
    ca = x509.load_pem_x509_certificate(data["ca"].encode())
    signer = serialization.load_pem_private_key(data["ca_key"].encode(), password=None)
    leaf = certificate(HOSTNAME, key, ca, signer)
    app = f"DATABASE_URL=postgresql://dm_game:{data['app']}@db:5432/deepmine\n"
    app += f"JWT_SECRET={data['jwt']}\nALLOWED_ORIGINS=https://{HOSTNAME},https://{HOSTNAME}:19443\n"
    app += "TRUSTED_PROXY_IPS=10.246.233.4\nREQUIRE_SYNC_REPLICA=true\nNODE_ENV=production\n"
    init = []
    for role, field, rights in [("dm_game", "app", ""), ("dm_replica", "repl", "REPLICATION")]:
        init.append(f"""SELECT format('CREATE ROLE %I LOGIN {rights} PASSWORD %L','{role}','{data[field]}')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='{role}')\n\\gexec\n""")
    init.extend(
        [
            "GRANT pg_read_all_stats TO dm_game;\n",
            "ALTER ROLE dm_game SET synchronous_commit='remote_apply';\n",
        ]
    )
    return {
        ".env": f"GAME_IMAGE=deep-mine:private-{image_id[7:19]}\nEXPECTED_IMAGE_ID={image_id}\n",
        "MODE": "single-host-synthetic\n",
        "secrets/admin": data["admin"] + "\n",
        "secrets/init.sql": "".join(init),
        "secrets/pgpass": f"*:*:*:dm_replica:{data['repl']}\n",
        "secrets/app.env": app,
        "secrets/migrate.env": f"DATABASE_URL=postgresql://postgres:{data['admin']}@db:5432/deepmine\n",
        "secrets/tls/ca.pem": data["ca"],
        "secrets/tls/key.pem": pem(key).decode(),
        "secrets/tls/cert.pem": leaf.public_bytes(serialization.Encoding.PEM).decode(),
    }


def run(ssh, command, payload=None):
    with ssh.get_transport().open_session(timeout=30) as channel:
        channel.settimeout(240)
        channel.set_combine_stderr(True)
        channel.exec_command(command)
        if payload is not None:
            channel.sendall(payload)
        channel.shutdown_write()
        output = channel.makefile("rb").read().decode(errors="replace")
        if channel.recv_exit_status():
            raise RuntimeError(output.strip() or "Private staging failed")
        return output


def release_ids(archive):
    def checked(tar, descriptor):
        digest = descriptor["digest"]
        blob = tar.extractfile("blobs/sha256/" + digest.split(":", 1)[1]).read()
        if "sha256:" + hashlib.sha256(blob).hexdigest() != digest:
            raise ValueError("Docker archive digest mismatch")
        return json.loads(blob)

    with tarfile.open(archive) as tar:
        manifest = json.load(tar.extractfile("manifest.json"))
        (record,) = [m for m in manifest if "deep-mine:lb-final" in (m.get("RepoTags") or [])]
        image_id = "sha256:" + hashlib.sha256(tar.extractfile(record["Config"]).read()).hexdigest()
        accepted = [image_id]
        if "index.json" in tar.getnames():
            index = json.load(tar.extractfile("index.json"))
            for entry in index["manifests"]:
                doc = checked(tar, entry)
                candidates = doc.get("manifests") or [entry]
                for candidate in candidates:
                    item = checked(tar, candidate)
                    if item.get("config", {}).get("digest") == image_id:
                        accepted.extend([candidate["digest"], entry["digest"]])
        return image_id, list(dict.fromkeys(accepted))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--target", required=True)
    p.add_argument("--known-hosts", required=True)
    p.add_argument("--identity", required=True)
    p.add_argument("--operator-dir", required=True, type=Path)
    p.add_argument("--archive", required=True, type=Path)
    a = p.parse_args()
    if a.target.startswith("-"):
        p.error("invalid SSH destination")
    data = materials(a.operator_dir)
    image_id, accepted = release_ids(a.archive)
    with a.archive.open("rb") as f:
        archive_sha = hashlib.file_digest(f, "sha256").hexdigest()
    user, host = a.target.split("@", 1)
    ssh = paramiko.SSHClient()
    ssh.load_host_keys(a.known_hosts)
    ssh.connect(
        host,
        username=user,
        key_filename=a.identity,
        allow_agent=False,
        look_for_keys=False,
        timeout=20,
        banner_timeout=20,
        auth_timeout=20,
    )
    ssh.get_transport().set_keepalive(15)
    try:
        stage(ssh, data, image_id, accepted, archive_sha, a.archive)
    finally:
        ssh.close()


def stage(ssh, data, image_id, accepted, archive_sha, archive):
    marker = hashlib.sha256(data["admin"].encode()).hexdigest()
    inspect = """docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' deep-mine:lb-final"""
    match = " | ".join(item + "' linux/amd64'" for item in accepted)
    setup = f"""set -eu; umask 077; d={REMOTE}
if test -d "$d" && ! test -f "$d/.deep-mine-private-v1"; then exit 2; fi
install -d -m 0700 "$d" "$d/releases" "$d/secrets/tls"; cd "$d"; touch .deep-mine-private-v1
test ! -e .peer-link-pending && test ! -e .writer-link-pending || {{ echo 'Complete the pending peer configuration first' >&2; exit 1; }}
if test -e MODE; then test "$(cat MODE)" = single-host-synthetic; fi
if test -f cluster.id; then test "$(cat cluster.id)" = {marker}; else echo {marker} >cluster.id; fi
case "$({inspect} 2>/dev/null || true)" in {match}) echo loaded; exit 0 ;; esac
saved=releases/game-{image_id[7:19]}.tar.gz
if test -f "$saved"; then
  echo '{archive_sha}  '"$saved" | sha256sum --check --status
  docker load -i "$saved" >/dev/null
  case "$({inspect})" in {match}) echo loaded ;; *) echo 'Retained archive does not match this platform'; exit 1 ;; esac
fi"""
    state = run(ssh, setup)
    if "loaded" not in state.splitlines():
        part = REMOTE + "/releases/upload-" + secrets.token_hex(12) + ".part"
        with ssh.open_sftp() as sftp:
            sftp.get_channel().settimeout(90)
            try:
                print("Uploading private image archive", flush=True)
                sftp.put(str(archive), part)
                sftp.chmod(part, 0o600)
                load = f"""set -eu; umask 077; cd {REMOTE}/releases; part={part}
echo '{archive_sha}  '"$part" | sha256sum --check --status
docker load -i "$part" >/dev/null; mv "$part" game-{image_id[7:19]}.tar.gz"""
                run(ssh, load)
            finally:
                try:
                    sftp.remove(part)
                except FileNotFoundError:
                    pass
    files = config(data, image_id)
    for name in (
        "compose.yml",
        "standby.sh",
        "nginx.conf",
        "prepare-primary.sh",
        "test-readiness.sh",
        "test-second-origin.yml",
    ):
        files[name] = (SOURCE / name).read_text(encoding="utf-8")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, contents in files.items():
            raw = contents.encode()
            info = tarfile.TarInfo(name)
            info.mode = 0o600
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
    install = f"""set -eu; cd {REMOTE}; umask 077; exec 9>prepare.lock; flock -w 30 9
case "$({inspect})" in {match}) ;; *) echo 'Loaded Docker image identity mismatch' >&2; exit 1 ;; esac
docker tag deep-mine:lb-final deep-mine:private-{image_id[7:19]}
tar --no-same-owner -xzf -; chmod 0644 nginx.conf standby.sh
native_id=$(docker image inspect --format '{{{{.Id}}}}' deep-mine:private-{image_id[7:19]})
sed -i "s/^EXPECTED_IMAGE_ID=.*/EXPECTED_IMAGE_ID=$native_id/" .env
for image in $(awk '/^  image: postgres:|^    image: nginx:/ {{print $2}}' compose.yml); do
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >/dev/null; done
bash prepare-primary.sh"""
    sys.stdout.write(run(ssh, install, buf.getvalue()))
    print("Private release config digest", image_id)


if __name__ == "__main__":
    main()
