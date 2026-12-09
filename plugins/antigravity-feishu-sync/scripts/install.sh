#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_SRC="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/antigravity-feishu-sync"

mkdir -p "$(dirname "${TARGET_DIR}")"
chmod +x "${PLUGIN_SRC}/scripts/hook.sh"

if [[ -L "${TARGET_DIR}" || -e "${TARGET_DIR}" ]]; then
  echo "Plugin target already exists at ${TARGET_DIR}; leaving it unchanged."
  echo "Remove it first if you want to relink to ${PLUGIN_SRC}."
  exit 0
fi

ln -s "${PLUGIN_SRC}" "${TARGET_DIR}"
echo "Linked Antigravity plugin: ${TARGET_DIR} -> ${PLUGIN_SRC}"
