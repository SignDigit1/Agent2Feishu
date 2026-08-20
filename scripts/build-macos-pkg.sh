#!/bin/bash

set -euo pipefail
export COPYFILE_DISABLE=1

WORKSPACE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGIN_MANIFEST="$WORKSPACE_ROOT/plugins/codex-feishu-sync/.codex-plugin/plugin.json"
OUTPUT_DIRECTORY="${1:-$WORKSPACE_ROOT/release}"
NODE_EXECUTABLE="$(command -v node)"
ARCHITECTURE="$(uname -m)"
PACKAGE_VERSION="$(node -e 'const p=require(process.argv[1]); process.stdout.write(p.version.split("+")[0])' "$PLUGIN_MANIFEST")"
RELEASE_ID="${PACKAGE_VERSION}-$(date -u +%Y%m%d%H%M%S)-$(git -C "$WORKSPACE_ROOT" rev-parse --short=8 HEAD)"
PACKAGE_NAME="Codex-Feishu-Sync-${PACKAGE_VERSION}-${ARCHITECTURE}.pkg"
PACKAGE_PATH="$OUTPUT_DIRECTORY/$PACKAGE_NAME"
BUILD_DIRECTORY="$(mktemp -d "${TMPDIR:-/tmp}/codex-feishu-pkg.XXXXXX")"
PACKAGE_ROOT="$BUILD_DIRECTORY/root"
PACKAGE_SCRIPTS="$BUILD_DIRECTORY/scripts"
RELEASE_ROOT="$PACKAGE_ROOT/Library/Application Support/Codex Feishu Sync/Release/$RELEASE_ID"
RUNTIME_ROOT="$RELEASE_ROOT/runtime"
APP_BUNDLE="$RUNTIME_ROOT/app/Codex Feishu Sync.app"
APP_EXECUTABLE="$APP_BUNDLE/Contents/MacOS/Codex Feishu Sync"
MARKETPLACE_ROOT="$RELEASE_ROOT/marketplace"

cleanup() {
  rm -rf "$BUILD_DIRECTORY"
}
trap cleanup EXIT

mkdir -p "$OUTPUT_DIRECTORY" "$PACKAGE_SCRIPTS" "$RELEASE_ROOT"

cd "$WORKSPACE_ROOT"
pnpm build
pnpm exec tsup apps/bridge/src/main.ts --format cjs --platform node --out-dir apps/bridge/dist --clean --external better-sqlite3
swift build -c release --package-path apps/macos
pnpm validate:plugin
pnpm --filter @codex-feishu/bridge deploy --prod "$RUNTIME_ROOT"
mkdir -p "$RUNTIME_ROOT/js" "$RUNTIME_ROOT/bin" "$APP_BUNDLE/Contents/MacOS"
rm -rf "$RUNTIME_ROOT/src" "$RUNTIME_ROOT/test" "$RUNTIME_ROOT/dist"
rm -f "$RUNTIME_ROOT/tsconfig.json" "$RUNTIME_ROOT/pnpm-workspace.yaml"

install -m 0644 apps/bridge/dist/main.js "$RUNTIME_ROOT/js/bridge.cjs"
install -m 0644 apps/hook-client/dist/main.js "$RUNTIME_ROOT/js/hook.js"
install -m 0644 apps/control-cli/dist/main.js "$RUNTIME_ROOT/js/control.js"
install -m 0755 apps/macos/.build/release/CodexFeishuMenu "$APP_EXECUTABLE"
install -m 0755 apps/macos/.build/release/codex-feishu-keychain "$RUNTIME_ROOT/bin/codex-feishu-keychain"
install -m 0755 apps/macos/.build/release/codex-feishu-ui-send "$RUNTIME_ROOT/bin/codex-feishu-ui-send"
install -m 0755 "$NODE_EXECUTABLE" "$RUNTIME_ROOT/bin/Codex Feishu Sync Runtime"

cat > "$APP_BUNDLE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleDisplayName</key><string>Codex Feishu Sync</string>
  <key>CFBundleExecutable</key><string>Codex Feishu Sync</string>
  <key>CFBundleIdentifier</key><string>com.codex-feishu-sync.app</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Codex Feishu Sync</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSDesktopFolderUsageDescription</key><string>用于在飞书远程操作任务时访问桌面中的项目文件。</string>
  <key>NSDocumentsFolderUsageDescription</key><string>用于在飞书远程操作任务时访问文稿中的项目文件。</string>
  <key>NSDownloadsFolderUsageDescription</key><string>用于在飞书远程操作任务时访问下载目录中的项目文件。</string>
</dict>
</plist>
PLIST

CODESIGN_IDENTITY="${CODEX_FEISHU_CODESIGN_IDENTITY:-$(security find-identity -v -p codesigning | awk '/Apple Development:/ {print $2; exit}')}"
if [[ -z "$CODESIGN_IDENTITY" ]]; then
  echo "A stable Apple Development code-signing identity is required." >&2
  exit 1
fi
codesign --force --options runtime --timestamp=none --sign "$CODESIGN_IDENTITY" "$APP_BUNDLE"
codesign --verify --strict "$APP_BUNDLE"

mkdir -p "$MARKETPLACE_ROOT/.agents/plugins" "$MARKETPLACE_ROOT/plugins"
ditto plugins/codex-feishu-sync "$MARKETPLACE_ROOT/plugins/codex-feishu-sync"
node - "$WORKSPACE_ROOT/.agents/plugins/marketplace.json" "$MARKETPLACE_ROOT/.agents/plugins/marketplace.json" <<'NODE'
const fs = require("node:fs");
const source = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
source.name = "codex-feishu-sync-release";
source.interface = { displayName: "Codex Feishu Sync" };
fs.writeFileSync(process.argv[3], `${JSON.stringify(source, null, 2)}\n`);
NODE

node - "$RELEASE_ROOT/release.json" "$RELEASE_ID" "$PACKAGE_VERSION" "$ARCHITECTURE" <<'NODE'
const fs = require("node:fs");
fs.writeFileSync(process.argv[2], `${JSON.stringify({
  releaseId: process.argv[3],
  version: process.argv[4],
  architecture: process.argv[5],
}, null, 2)}\n`);
NODE

cat > "$PACKAGE_SCRIPTS/postinstall" <<'POSTINSTALL'
#!/bin/bash

set -euo pipefail

RELEASE_ID="__RELEASE_ID__"
GLOBAL_SUPPORT="/Library/Application Support/Codex Feishu Sync"
RELEASE_ROOT="$GLOBAL_SUPPORT/Release/$RELEASE_ID"
GLOBAL_CURRENT="$GLOBAL_SUPPORT/current"
CONSOLE_USER="$(stat -f '%Su' /dev/console)"

if [[ -z "$CONSOLE_USER" || "$CONSOLE_USER" == "root" || "$CONSOLE_USER" == "loginwindow" ]]; then
  echo "Codex Feishu Sync requires an active macOS user session." >&2
  exit 1
fi

USER_UID="$(id -u "$CONSOLE_USER")"
USER_HOME="$(dscl . -read "/Users/$CONSOLE_USER" NFSHomeDirectory | awk '{print $2}')"
USER_SUPPORT="$USER_HOME/Library/Application Support/Codex Feishu Sync"
USER_BIN="$USER_SUPPORT/bin"
USER_LOGS="$USER_SUPPORT/logs"
USER_MARKETPLACE="$USER_SUPPORT/marketplace"
LAUNCH_AGENTS="$USER_HOME/Library/LaunchAgents"
BRIDGE_LABEL="com.codex-feishu-sync.bridge"
MENU_LABEL="com.codex-feishu-sync.menu"
BRIDGE_PLIST="$LAUNCH_AGENTS/$BRIDGE_LABEL.plist"
MENU_PLIST="$LAUNCH_AGENTS/$MENU_LABEL.plist"

run_as_user() {
  launchctl asuser "$USER_UID" sudo -u "$CONSOLE_USER" env HOME="$USER_HOME" USER="$CONSOLE_USER" LOGNAME="$CONSOLE_USER" "$@"
}

write_wrapper() {
  local destination="$1"
  local entry="$2"
  printf '#!/bin/sh\nexec "%s/bin/Codex Feishu Sync Runtime" "%s/%s" "$@"\n' "$GLOBAL_CURRENT" "$GLOBAL_CURRENT" "$entry" > "$destination"
  chmod 0755 "$destination"
}

write_launch_agent() {
  local destination="$1"
  local label="$2"
  local executable="$3"
  local stdout_path="$4"
  local stderr_path="$5"
  local keep_alive="$6"
  shift 6
  rm -f "$destination"
  /usr/libexec/PlistBuddy -c "Add :Label string $label" "$destination"
  /usr/libexec/PlistBuddy -c "Add :ProgramArguments array" "$destination"
  /usr/libexec/PlistBuddy -c "Add :ProgramArguments:0 string $executable" "$destination"
  local argument_index=1
  for argument in "$@"; do
    /usr/libexec/PlistBuddy -c "Add :ProgramArguments:$argument_index string $argument" "$destination"
    argument_index=$((argument_index + 1))
  done
  /usr/libexec/PlistBuddy -c "Add :RunAtLoad bool true" "$destination"
  /usr/libexec/PlistBuddy -c "Add :KeepAlive bool $keep_alive" "$destination"
  /usr/libexec/PlistBuddy -c "Add :StandardOutPath string $stdout_path" "$destination"
  /usr/libexec/PlistBuddy -c "Add :StandardErrorPath string $stderr_path" "$destination"
  plutil -convert xml1 "$destination"
  chmod 0600 "$destination"
}

launchctl bootout "gui/$USER_UID/$BRIDGE_LABEL" >/dev/null 2>&1 || true
launchctl bootout "gui/$USER_UID/$MENU_LABEL" >/dev/null 2>&1 || true

mkdir -p "$USER_BIN" "$USER_LOGS" "$LAUNCH_AGENTS"
rm -f "$GLOBAL_CURRENT.next"
ln -s "$RELEASE_ROOT/runtime" "$GLOBAL_CURRENT.next"
mv -fh "$GLOBAL_CURRENT.next" "$GLOBAL_CURRENT"
rm -f "$USER_SUPPORT/current"
ln -s "$GLOBAL_CURRENT" "$USER_SUPPORT/current"

write_wrapper "$USER_BIN/codex-feishu-bridge" "js/bridge.cjs"
write_wrapper "$USER_BIN/codex-feishu-hook" "js/hook.js"
write_wrapper "$USER_BIN/codex-feishu-ctl" "js/control.js"
install -m 0755 "$GLOBAL_CURRENT/bin/codex-feishu-ui-send" "$USER_BIN/codex-feishu-ui-send"

APP_EXECUTABLE="$GLOBAL_CURRENT/app/Codex Feishu Sync.app/Contents/MacOS/Codex Feishu Sync"
write_launch_agent "$BRIDGE_PLIST" "$BRIDGE_LABEL" "$APP_EXECUTABLE" "$USER_LOGS/bridge.log" "$USER_LOGS/bridge.error.log" true "$GLOBAL_CURRENT/bin/Codex Feishu Sync Runtime" "$GLOBAL_CURRENT/js/bridge.cjs"
write_launch_agent "$MENU_PLIST" "$MENU_LABEL" "$APP_EXECUTABLE" "$USER_LOGS/menu.log" "$USER_LOGS/menu.error.log" false

rm -rf "$USER_MARKETPLACE"
ditto "$RELEASE_ROOT/marketplace" "$USER_MARKETPLACE"
chown -R "$CONSOLE_USER":staff "$USER_SUPPORT"
chown "$CONSOLE_USER":staff "$LAUNCH_AGENTS" "$BRIDGE_PLIST" "$MENU_PLIST"

CODEX_EXECUTABLE=""
for candidate in "/Applications/Codex.app/Contents/Resources/codex" "/Applications/ChatGPT.app/Contents/Resources/codex"; do
  if [[ -x "$candidate" ]]; then
    CODEX_EXECUTABLE="$candidate"
    break
  fi
done
if [[ -z "$CODEX_EXECUTABLE" ]]; then
  echo "Codex desktop app was not found in /Applications." >&2
  exit 1
fi

run_as_user "$CODEX_EXECUTABLE" plugin remove codex-feishu-sync@codex-feishu-sync-release >/dev/null 2>&1 || true
run_as_user "$CODEX_EXECUTABLE" plugin remove codex-feishu-sync@personal >/dev/null 2>&1 || true
run_as_user "$CODEX_EXECUTABLE" plugin marketplace remove codex-feishu-sync-release >/dev/null 2>&1 || true
run_as_user "$CODEX_EXECUTABLE" plugin marketplace add "$USER_MARKETPLACE" >/dev/null
run_as_user "$CODEX_EXECUTABLE" plugin add codex-feishu-sync@codex-feishu-sync-release >/dev/null

launchctl bootstrap "gui/$USER_UID" "$BRIDGE_PLIST"
launchctl kickstart -k "gui/$USER_UID/$BRIDGE_LABEL"
launchctl bootstrap "gui/$USER_UID" "$MENU_PLIST"
launchctl kickstart -k "gui/$USER_UID/$MENU_LABEL"

exit 0
POSTINSTALL

python3 - "$PACKAGE_SCRIPTS/postinstall" "$RELEASE_ID" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
path.write_text(path.read_text().replace("__RELEASE_ID__", sys.argv[2]))
PY
chmod 0755 "$PACKAGE_SCRIPTS/postinstall"
xattr -cr "$PACKAGE_ROOT"
find "$PACKAGE_ROOT" -type f -name '._*' -delete

rm -f "$PACKAGE_PATH"
pkgbuild \
  --root "$PACKAGE_ROOT" \
  --scripts "$PACKAGE_SCRIPTS" \
  --identifier "com.codex-feishu-sync.pkg" \
  --version "$PACKAGE_VERSION" \
  --install-location "/" \
  "$PACKAGE_PATH"

pkgutil --check-signature "$PACKAGE_PATH" || true
echo "$PACKAGE_PATH"
