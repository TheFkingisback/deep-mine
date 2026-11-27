"""Stage the production certificate, site and proxy without touching active Nginx or DNS."""

import argparse
from contextlib import ExitStack
import hashlib
from ipaddress import IPv4Address, ip_network
import os
from pathlib import Path
import re
import stat

from cryptography import x509
from cryptography.hazmat.primitives import serialization
import requests

from peer import command, connect, file

HOST = "deep-mine.pontes.uk"
RELEASE = "/srv/deep-mine-release"
TLS = "/etc/ssl/deep-mine"
NGINX = "nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae"
API = "https://api.cloudflare.com/client/v4"


def public_text(url):
    response = requests.get(url, timeout=20)
    response.raise_for_status()
    return response.text.strip() + "\n"


def legacy_assets(edu):
    directory = "/root/deep-mine/client/dist/assets"
    with edu.open_sftp() as sftp:
        assets = {}
        for entry in sftp.listdir_attr(directory):
            if not stat.S_ISREG(entry.st_mode) or not re.fullmatch(
                r"[A-Za-z0-9_.-]+\.(js|css|woff2?|png|webp|svg)", entry.filename
            ):
                raise ValueError("Unexpected legacy public asset")
            if entry.st_size > 16 * 1024 * 1024:
                raise ValueError("Unexpected legacy asset size")
            with sftp.open(f"{directory}/{entry.filename}", "rb") as handle:
                assets[entry.filename] = handle.read()
        if not assets:
            raise ValueError("Legacy site has no assets")
        return assets


def prepare_cert(client, session, zone, tls):
    command(
        client,
        f"test ! -L {tls}; if ! test -d {tls}; then install -d -m 0700 {tls}; fi; cd {tls}; test ! -L origin.crt; test ! -L origin.key",
    )
    roots = "".join(
        public_text("https://developers.cloudflare.com/ssl/static/origin_ca_" + key + "_root.pem")
        for key in ("rsa", "ecc")
    )
    file(client, tls + "/cloudflare-roots.pem", roots)
    present = command(client, f"cd {tls}; if test -s origin.crt; then echo yes; fi")
    if not present:
        csr = command(
            client,
            f"""cd {tls}; umask 077
if ! test -e origin.key; then openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out origin.key; fi
openssl req -new -key origin.key -subj /CN={HOST} -addext subjectAltName=DNS:{HOST}""",
        )
        pub = (
            x509.load_pem_x509_csr(csr.encode())
            .public_key()
            .public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        )
        available = session.get(API + "/certificates", params={"zone_id": zone}, timeout=20)
        available.raise_for_status()
        items = available.json()["result"]
        pem = None
        for item in items:
            if item.get("hostnames") != [HOST] or not item.get("certificate") or item.get("revoked_at"):
                continue
            cert = x509.load_pem_x509_certificate(item["certificate"].encode())
            if (
                cert.public_key().public_bytes(
                    serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
                )
                == pub
            ):
                pem = item["certificate"]
                break
        if not pem:
            response = session.post(
                API + "/certificates",
                json={
                    "hostnames": [HOST],
                    "requested_validity": 365,
                    "request_type": "origin-ecc",
                    "csr": csr,
                },
                timeout=25,
            )
            response.raise_for_status()
            pem = response.json()["result"]["certificate"]
        file(client, tls + "/origin.crt", pem.rstrip() + "\n")
    command(
        client,
        f"""cd {tls}; test -s origin.key
openssl verify -CAfile cloudflare-roots.pem -verify_hostname {HOST} origin.crt
openssl x509 -in origin.crt -checkend 86400 -noout
cmp <(openssl pkey -in origin.key -pubout) <(openssl x509 -in origin.crt -pubkey -noout)""",
    )


def prepare(client, session, zone, assets, edu=False):
    command(
        client,
        f"""test -f .deep-mine-private-v1
if test -e {RELEASE}; then test -f {RELEASE}/.deep-mine-owned; else install -d -m 0755 {RELEASE}; touch {RELEASE}/.deep-mine-owned; fi
install -d -m 0755 {RELEASE}/site/assets
source .env; test "$(docker inspect --type image --format '{{{{.Id}}}}' "$GAME_IMAGE")" = "$EXPECTED_IMAGE_ID"
cp -R site/. {RELEASE}/site/
test -s {RELEASE}/site/index.html""",
    )
    for name, content in assets.items():
        dest = RELEASE + "/site/assets/" + name
        digest = hashlib.sha256(content).hexdigest()
        if command(
            client, "if test -e " + dest + "; then sha256sum " + dest + " | cut -d' ' -f1; fi"
        ) not in ("", digest):
            raise ValueError("Published assets share a name with different content")
        file(client, dest, content)
        command(client, "chmod 0644 " + dest)
    tls = TLS + "-prepared" if edu else TLS
    prepare_cert(client, session, zone, tls)
    ranges = []
    for version in (4, 6):
        parsed = [
            ip_network(s)
            for s in public_text("https://www.cloudflare.com/ips-v" + str(version)).splitlines()
        ]
        if not parsed or any(n.version != version or not n.is_global or n.prefixlen == 0 for n in parsed):
            raise ValueError("Invalid Cloudflare edge networks")
        ranges.extend(map(str, parsed))
    template = (Path(__file__).parent / "origin.conf.in").read_text(encoding="utf-8")
    config = (
        template.replace(TLS + "/", tls + "/")
        .replace("TRUSTED_NETWORKS", "\n".join("    set_real_ip_from " + n + ";" for n in ranges))
        .replace("EDGE_NETWORKS", "\n".join("    " + n + " 1;" for n in ranges))
        .replace("GAME_PORT", "9001" if edu else "19001")
    )
    file(client, RELEASE + "/origin.conf", config)
    command(
        client,
        f"""chmod 0644 {RELEASE}/origin.conf
docker run --rm --network none -v {RELEASE}/origin.conf:/etc/nginx/conf.d/default.conf:ro -v {tls}:{tls}:ro -v {RELEASE}/site:{RELEASE}/site:ro --entrypoint nginx {NGINX} -t""",
    )
    verify_release(client)
    record_release(client, edu)


def record_release(client, edu):
    digest = command(
        client,
        """source .env
actual=$(docker inspect --type image --format '{{.Id}}' "$GAME_IMAGE")
test "$actual" = "$EXPECTED_IMAGE_ID"
printf '%s' "$actual" """,
    )
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("Invalid release identity")
    file(
        client,
        RELEASE + "/release.env",
        f"GAME_IMAGE={digest}\nGAME_PORT={9001 if edu else 19001}\nSTATIC_ROOT={RELEASE}/site\n"
        f"ALLOWED_ORIGINS=https://{HOST}\nREQUIRE_SYNC_REPLICA=true\n",
    )


def verify_release(client):
    private = Path(__file__).resolve().parent
    for source in (
        private / "test-ingress.sh",
        private.parents[1] / "deploy.sh",
        private.parents[1] / "docker-compose.yml",
    ):
        file(client, RELEASE + "/" + source.name, source.read_text(encoding="utf-8"))
    if command(client, "command -v nginx || true") == "":
        address = IPv4Address(
            command(
                client,
                "ip -4 route get 1.1.1.1 | awk '{for(i=1;i<NF;i++) if($i==\"src\"){print $(i+1);exit}}'",
            )
        )
        if address.is_loopback or address.is_unspecified:
            raise ValueError("Expected the address of the ingress interface")
        file(
            client,
            RELEASE + "/origin-docker.yml",
            (private / "origin-docker.yml").read_text(encoding="utf-8"),
        )
        command(
            client,
            f"""cd {RELEASE}; sed 's/listen 443 ssl;/listen {address}:443 ssl;/' origin.conf >standalone.conf
chmod 0644 standalone.conf
grep -Fq 'listen {address}:443 ssl;' standalone.conf
docker compose -f origin-docker.yml config -q
docker run --rm --network none --sysctl net.ipv4.ip_nonlocal_bind=1 -v "$PWD/standalone.conf:/etc/nginx/conf.d/default.conf:ro" -v {TLS}:{TLS}:ro --entrypoint nginx {NGINX} -t""",
        )
    print(
        command(
            client,
            f"cd {RELEASE}; chmod 0750 deploy.sh test-ingress.sh; bash -n deploy.sh; bash test-ingress.sh",
        ),
        flush=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("edu", "edu-known-hosts", "target", "target-known-hosts", "identity", "zone-id"):
        parser.add_argument("--" + arg, required=True)
    args = parser.parse_args()
    if not re.fullmatch("[0-9a-f]{32}", args.zone_id):
        parser.error("Invalid zone ID")
    with ExitStack() as stack:
        edu = connect(stack, args.edu, args.identity, args.edu_known_hosts)
        target = (
            edu
            if args.target == args.edu
            else connect(stack, args.target, args.identity, args.target_known_hosts)
        )
        session = stack.enter_context(requests.Session())
        session.headers["Authorization"] = "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]
        prepare(target, session, args.zone_id, legacy_assets(edu), edu=target is edu)
