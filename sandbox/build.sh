#!/usr/bin/env sh
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
CC="${CC:-gcc}"

RAW_ARCH="${TARGET_ARCH:-$(uname -m)}"
case "$RAW_ARCH" in
  x86_64|amd64|x64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "build.sh: unsupported architecture: $RAW_ARCH" >&2
    exit 1
    ;;
esac

OUT="${1:-$HERE/pr-agent-landlock-$ARCH}"
SRC="$HERE/landlock.c"
COMMON_FLAGS="-O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2"

if [ "${STATIC:-auto}" = "1" ]; then
  # shellcheck disable=SC2086
  "$CC" $COMMON_FLAGS -static -s -o "$OUT" "$SRC"
elif [ "${STATIC:-auto}" = "0" ]; then
  # shellcheck disable=SC2086
  "$CC" $COMMON_FLAGS -s -o "$OUT" "$SRC"
else
  # shellcheck disable=SC2086
  if ! "$CC" $COMMON_FLAGS -static -s -o "$OUT" "$SRC" 2>/dev/null; then
    "$CC" $COMMON_FLAGS -s -o "$OUT" "$SRC"
  fi
fi

chmod 0755 "$OUT"
echo "built $OUT"
