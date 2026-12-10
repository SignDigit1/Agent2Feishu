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

codex_command=${CODEX_FEISHU_CODEX_COMMAND:-codex}
"$codex_command" --version
if [[ "${1:-}" == "--shared-control" ]]; then
  "$codex_command" app-server generate-ts --experimental --out "$temporary_dir"
  # Copy the selected protocol surface and any newly introduced dependencies,
  # without regenerating unrelated existing protocol contracts.
  node --input-type=module - "$temporary_dir" "$output_dir" <<'NODE'
import fs from "node:fs";
import path from "node:path";
const [source, destination] = process.argv.slice(2);
const selected = ["TurnSteerParams", "TurnSteerResponse", "ThreadResumeParams", "ThreadResumeResponse"];
const visited = new Set();
function copy(relative, replace = false) {
  if (visited.has(relative)) return;
  visited.add(relative);
  const target = path.join(destination, relative);
  if (!replace && fs.existsSync(target)) return;
  const text = fs.readFileSync(path.join(source, relative), "utf8");
  for (const match of text.matchAll(/from "(\.[^"]+)"/g)) copy(path.normalize(path.join(path.dirname(relative), match[1] + ".ts")));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(source, relative), target);
}
for (const name of selected) copy(`v2/${name}.ts`, true);
NODE
  exit 0
fi
if [[ "${1:-}" == "--thread-queue" ]]; then
  "$codex_command" app-server generate-ts --experimental --out "$temporary_dir"
  for schema in ThreadQueueAddParams ThreadQueueAddResponse QueuedSubmission; do
    cp "$temporary_dir/v2/$schema.ts" "$output_dir/v2/$schema.ts"
  done
  exit 0
fi
"$codex_command" app-server generate-ts --out "$temporary_dir"

rm -rf -- "$output_dir"
mv -- "$temporary_dir" "$output_dir"
trap - EXIT
