#!/bin/sh
set -eu

bun_package="${1:-bun@1.5.0-canary.20261219.1}"
prefix=/tmp/pr-agent-bun

npm install --global --prefix "$prefix" \
  --ignore-scripts \
  --engine-strict \
  --min-release-age=7 \
  --min-release-age-exclude=bun \
  --min-release-age-exclude=@oven/bun-linux-x64 \
  "$bun_package"

ln -sf "$prefix/lib/node_modules/bun/node_modules/@oven/bun-linux-x64/bin/bun" "$prefix/bin/bun"
"$prefix/bin/bun" install --frozen-lockfile
