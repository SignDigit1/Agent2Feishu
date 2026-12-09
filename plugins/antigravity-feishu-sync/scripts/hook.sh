#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.nvm/versions/node/$(ls -1 "${HOME}/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:${PATH}"

APP_SUPPORT="${HOME}/Library/Application Support/Antigravity Feishu Sync"
INSTALLED_HOOK="${APP_SUPPORT}/bin/antigravity-feishu-hook"

if [[ -x "${INSTALLED_HOOK}" ]]; then
  exec "${INSTALLED_HOOK}"
fi

# Resolve physical directory so symlinks under ~/.gemini/config/plugins/ work reliably.
SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE_HOOK="$(cd -P "${SCRIPT_DIR}/../../.." && pwd -P)/apps/antigravity-hook-client/dist/main.cjs"
if [[ -f "${WORKSPACE_HOOK}" ]]; then
  exec node "${WORKSPACE_HOOK}"
fi

# Fail open with valid empty protojson if bridge is not installed yet.
printf '{}'
