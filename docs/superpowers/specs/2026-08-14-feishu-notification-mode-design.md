# Feishu Notification Mode Design

## Outcome

Every Codex desktop input, processing state, and final reply continues to sync to Feishu. Before each visible Codex send, the mapped task group is idempotently muted for the configured owner, including groups created before authorization. A menu preference controls whether final replies mention the owner:

- `smart`: mention only when macOS is locked.
- `always`: always mention.
- `never`: never mention.

The default is `smart`. No mode drops, delays, queues, or replays messages.

## Boundaries

The bridge reads a strict non-secret `notificationMode` from `preferences.json`. macOS lock detection is fail-quiet: an unreadable lock state behaves as unlocked and therefore does not mention in `smart` mode. Only terminal Codex reply content is mentioned; user input and processing cards are never mentioned.

Muting uses Feishu's user-only chat setting API immediately before each visible Codex send. The write is idempotent, so no additional read permission is required; historical mapped groups are corrected on their next message. The OAuth access/refresh token bundle is stored only in macOS Keychain and refreshed before expiry. The authorization callback binds to loopback, verifies state, and requests only `im:chat.user_setting:write offline_access`. Missing or failed user authorization produces a redacted warning and never stops normal synchronization.

## Failure handling

Group creation remains durable even if muting fails. The bridge warns without exposing tokens and retries the idempotent mute action when the same active mapping is reconciled. Mention policy failure cannot prevent reply delivery. Existing group names, archive behavior, inbound controls, and approval flows are unchanged.

## Verification

Tests cover strict preference parsing, lock-state parsing, all three mention decisions, OAuth token refresh/storage privacy, exact mute request shape, group-creation integration, terminal-card mention rendering, CLI persistence, and native menu argument mapping.
