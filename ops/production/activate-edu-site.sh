#!/bin/sh
# Install one validated Deep Mine virtual host without restarting Nginx or the game.
set -eu
cd /srv/deep-mine-production
case "${1:-}" in hold|release|legacy) variant="$1";; *) exit 2;; esac
case "${2:-}" in *[!a-f0-9]*|'') exit 2;; esac
[ "${#2}" = 64 ]
site=/etc/nginx/sites-available/deepmine
[ "$(readlink -f /etc/nginx/sites-enabled/deepmine)" = "$site" ]
exec 9>.site.lock
flock -w 10 9
[ "$(sha256sum "$site" | cut -d' ' -f1)" = "$2" ]
candidate="edu-$variant.conf"
grep -q 'server_name deep-mine.pontes.uk' "$candidate"
current=$(mktemp /srv/deep-mine-production/.previous-site-XXXXXXXX)
tmp=$(mktemp /etc/nginx/sites-available/.deep-mine-XXXXXXXX)
trap 'rm -f -- "$current" "$tmp"' EXIT
cp -p "$site" "$current"
install -m 0644 "$candidate" "$tmp"
mv -f "$tmp" "$site"
if nginx -t && systemctl reload nginx; then
    sha256sum "$site" | cut -d' ' -f1
else
    install -m 0644 "$current" "$tmp"
    mv -f "$tmp" "$site"
    nginx -t && systemctl reload nginx
    exit 1
fi
