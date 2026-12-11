#!/bin/sh
set -eu

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  for candidate in \
    "$HOME/Library/pnpm/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$HOME/.volta/bin/node" \
    "$HOME/.local/bin/node"; do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ]; then
  echo "[antigravity-feishu-sidecar] node binary not found in PATH" >&2
  exit 1
fi

exec "$NODE_BIN" "./sidecar.mjs"
