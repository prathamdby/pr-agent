#!/bin/sh
set -eu

version="${AUBE_VERSION:-2.11.1}"
dest="${1:-/usr/local/bin}"
arch="${TARGETARCH:-$(uname -m)}"
case "$arch" in
  x86_64 | amd64) triple="x86_64-unknown-linux-gnu" ;;
  aarch64 | arm64) triple="aarch64-unknown-linux-gnu" ;;
  *)
    echo "unsupported architecture: $arch" >&2
    exit 1
    ;;
esac

mkdir -p "$dest"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
url="https://github.com/aubepkg/aube/releases/download/v${version}/aube-v${version}-${triple}.tar.gz"
curl -fsSL "$url" | tar -xz -C "$tmp"
install -m 755 "$tmp/aube" "$dest/aube"
"$dest/aube" --version
