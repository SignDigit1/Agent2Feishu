#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
workspace_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)

cd "$workspace_root"
exec pnpm --filter @codex-feishu/installer start -- "$@"
