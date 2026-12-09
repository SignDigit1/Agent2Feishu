# Antigravity Feishu Sync Plugin

Dedicated Feishu bot bridge plugin for **Google Antigravity**, sharing `@codex-feishu/core` and `@codex-feishu/feishu` while keeping all runtime state, sockets, credentials, and Feishu bots 100% isolated from `Codex Feishu Sync`.

## Quick Setup (After Build & Tests Pass)

1. Create a **new** Feishu self-built app (separate from your Codex bot) with Bot capability and Long Connection events (`im.message.receive_v1`).
2. Create `~/Library/Application Support/Antigravity Feishu Sync/config.json` (`chmod 600`) with your new bot's `appId`, `appSecret`, `botOpenId`, `ownerOpenId`, and a freshly generated `installNonce`.
3. Install/link the plugin into Antigravity:
   ```bash
   bash plugins/antigravity-feishu-sync/scripts/install.sh
   ```
4. Start the isolated Antigravity bridge daemon:
   ```bash
   pnpm --filter @codex-feishu/bridge exec tsx src/antigravity-main.ts
   ```
