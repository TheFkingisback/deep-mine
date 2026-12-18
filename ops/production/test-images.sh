#!/bin/sh
# Check the final images, including packages bundled outside the app lockfiles.
set -eu
for image in "${GAME_IMAGE:?}" "${SITE_IMAGE:?}"; do
  docker run --rm --network none --entrypoint sh "$image" -ec '
    check_version() {
      installed=$(apk --repositories-file /dev/null info -v | grep "^$1-[0-9]")
      echo "$installed"
      test -n "$installed"
      version=${installed#"$1"-}
      case "$(apk version -t "$version" "$2")" in
        "="|">") ;;
        *) exit 1 ;;
      esac
    }
    check_version busybox 1.37.0-r35
    check_version musl 1.2.6-r3
    check_version libssl3 3.5.10-r0
    check_version libcrypto3 3.5.10-r0
    if apk --repositories-file /dev/null info -e libxml2; then check_version libxml2 2.13.9-r5; fi
  '
done
docker run --rm --network none --entrypoint sh "$GAME_IMAGE" -ec '
  test "$(id -u)" != 0
  node --version
  if command -v npm || command -v corepack; then exit 1; fi
  packages=$(find /usr/local /app -type d \( -name cross-spawn -o -name tar \))
  test -z "$packages"
'
docker run --rm --network none "$SITE_IMAGE" nginx -t
