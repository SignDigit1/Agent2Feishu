#!/usr/bin/env bash
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_dir=${script_dir%/scripts}
output_dir="$project_dir/packages/codex/src/generated"
temporary_dir=$(mktemp -d)

cleanup() {
  rm -rf -- "$temporary_dir"
}
trap cleanup EXIT

codex --version
codex app-server generate-ts --out "$temporary_dir"

rm -rf -- "$output_dir"
mv -- "$temporary_dir" "$output_dir"
trap - EXIT
