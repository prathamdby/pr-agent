#!/bin/sh
set -eu

version="${BUN_VERSION:-1.4.5}"
dest="${1:-/usr/local/bin}"
arch="$(uname -m)"
case "$arch" in
  x86_64) asset="bun-linux-x64" ;;
  aarch64 | arm64) asset="bun-linux-aarch64" ;;
  *)
    echo "unsupported architecture: $arch" >&2
    exit 1
    ;;
esac

mkdir -p "$dest"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
url="https://github.com/oven-sh/bun/releases/download/bun-v${version}/${asset}.zip"
curl -fsSL "$url" -o "$tmp/bun.zip"
unzip -q "$tmp/bun.zip" -d "$tmp"
install -m 755 "$tmp/${asset}/bun" "$dest/bun"
"$dest/bun" --version
