---
name: antigravity-feishu-sync
description: Check status, configure, and troubleshoot the dedicated Antigravity Feishu Sync plugin and isolated local bridge.
---

# Antigravity Feishu Sync

This plugin connects Antigravity desktop conversations to a **dedicated Feishu bot** via an isolated local bridge. It never shares credentials, SQLite state, Unix sockets, or LaunchAgents with `Codex Feishu Sync`.

## Isolated Paths & Identifiers

- **Runtime directory**: `~/Library/Application Support/Antigravity Feishu Sync/`
- **Config file**: `~/Library/Application Support/Antigravity Feishu Sync/config.json` (mode `0600`)
- **Database**: `~/Library/Application Support/Antigravity Feishu Sync/sync.sqlite`
- **Hook IPC socket**: `~/Library/Application Support/Antigravity Feishu Sync/run/bridge.sock`
- **Language Server endpoint cache**: `~/Library/Application Support/Antigravity Feishu Sync/run/ls-endpoint.json`
- **Keychain service prefix**: `com.antigravity-feishu-sync.*`
- **LaunchAgent label**: `com.antigravity-feishu-sync.bridge`

## Configuring the Dedicated Second Feishu Bot

Create a **separate** Feishu custom app (do not reuse the Codex bot's `appId`/`appSecret`), enable Bot capability and Long Connection event subscription (`im.message.receive_v1`), then write `~/Library/Application Support/Antigravity Feishu Sync/config.json` (chmod `600`):

```json
{
  "appId": "cli_xxxxxxxx",
  "appSecret": "xxxxxxxxxxxxxxxx",
  "botOpenId": "ou_xxxxxxxx",
  "ownerOpenId": "ou_yyyyyyyy",
  "installNonce": "<random-uuid>",
  "defaultModel": "flash"
}
```

## How Desktop Conversation Wake-up Works

1. **Running conversation**: inbound Feishu messages are queued and injected at the next safe point via the `Stop` hook (`{"decision": "continue", "reason": "..."}`).
2. **Idle conversation**: inbound Feishu messages read recent context from `transcript.jsonl`, create a chained desktop conversation via `ConversationService.CreateConversation` in the same `projectId` and `conversationGroupId`, and re-bind the same Feishu group to the new active desktop conversation.
