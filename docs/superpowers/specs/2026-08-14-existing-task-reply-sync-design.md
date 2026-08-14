# Existing Codex Task Reply Sync

## Goal

After the bridge is enabled, synchronize new completed replies from Codex tasks that already existed before the plugin was loaded.

## Scope

- On the bridge's first scan, record each existing task's latest completed turn without sending historical content.
- On later scans, detect newly completed assistant turns and send them through the existing first-reply group creation and rich-card path.
- Deduplicate polling and Hook delivery with the existing thread ID plus turn ID identity.
- Do not change Feishu permissions, setup UI, message presentation, inbound handling, or historical backfill behavior.

## Failure behavior

- A read or send failure is reported through the existing warning path and retried on a later scan.
- A successful delivery advances the local observation cursor; failed deliveries do not.

## Verification

- Existing replies present at initial scan are not sent.
- A new reply on an old task creates its group and is sent once.
- The same turn observed by both polling and Hook is sent once.
