---
name: codex-feishu-sync
description: Set up and operate the local Codex Feishu Sync bridge.
---

# Codex Feishu Sync

Operate the local bridge through:

```bash
CTL="$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl"
"$CTL" status --json
```

For first-time setup, direct the user to the macOS menu-bar action `配置机器人…` and have them enter App ID, App Secret, and their Feishu phone number in the native window. Use 11 digits for mainland China numbers and include the `+` country/region code for overseas numbers. The native window sends the App Secret only through stdin to the local control process, which stores it in macOS Keychain. Use the terminal `setup` command only as a recovery fallback when the menu app cannot open.

Use `pause`/`resume` for global synchronization, `project` for project selection, `project --permissions` for access settings, `replace-bot` for a two-phase robot change, and `doctor --logs --redacted` for diagnostics. Never request or print App Secret or the user's phone number; setup accepts them only through the native window and writes the secret from stdin to macOS Keychain.

When diagnosing:

1. Run status, then doctor.
2. Treat `needs_confirmation` as an ambiguous external operation; do not replay it automatically.
3. Verify the mapped task/group/project using only hashed identifiers.
4. Check the seven daily SQLite backups before proposing restoration.
5. Refer to `docs/setup-feishu.md` and `docs/operations.md` in the source repository for setup, recovery, uninstall, and acceptance steps.

Do not expose the bridge through a public URL, tunnel, or webhook.
