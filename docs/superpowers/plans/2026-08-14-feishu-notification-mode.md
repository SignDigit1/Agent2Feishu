# Feishu Notification Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Always synchronize Codex messages while automatically muting new Feishu task groups and applying a user-selected final-reply mention policy.

**Architecture:** A focused bridge policy module owns strict preference and macOS lock detection. A Keychain-backed OAuth helper calls the user-only chat setting endpoint, while the existing reply stream receives a terminal mention decision. The control CLI and native menu persist one of `smart`, `always`, or `never`.

**Tech Stack:** TypeScript 6, Vitest, Node HTTP/OAuth, Feishu OpenAPI, Swift 6/AppKit, macOS Keychain.

## Global Constraints

- All messages always synchronize; there is no delayed replay or delivery gate.
- Default mode is `smart`.
- User OAuth tokens never enter JSON, SQLite, logs, process arguments, or test snapshots.
- A mute or lock-probe failure does not block group creation or reply delivery.
- Existing group lifecycle, inbound, approval, and archive behavior stay unchanged.

---

### Task 1: Notification policy and terminal mention

**Files:**
- Create: `apps/bridge/src/notification-policy.ts`
- Create: `apps/bridge/test/notification-policy.test.ts`
- Modify: `packages/feishu/src/cards/reply-card.ts`
- Modify: `packages/feishu/src/cards/stream-controller.ts`
- Modify: `apps/bridge/src/feishu-outbound.ts`

- [x] Write failing tests for strict preferences, lock parsing, three policy decisions, and terminal-only owner mention.
- [x] Run focused tests and confirm the missing behavior causes failure.
- [x] Implement the minimal policy and mention rendering.
- [x] Re-run focused tests and typechecks.

### Task 2: User OAuth and automatic group mute

**Files:**
- Create: `apps/bridge/src/feishu-user-auth.ts`
- Create: `apps/bridge/test/feishu-user-auth.test.ts`
- Modify: `apps/bridge/src/credentials.ts`
- Modify: `packages/feishu/src/groups.ts`
- Modify: `packages/feishu/test/groups.test.ts`
- Modify: `apps/bridge/src/main.ts`

- [x] Write failing tests for token bundle privacy/refresh, mute request shape, and post-create mute retry.
- [x] Run focused tests and confirm failures.
- [x] Implement Keychain token access, the official raw user-setting request, and non-blocking group integration.
- [x] Re-run focused tests and typechecks.

### Task 3: User selection and authorization entry

**Files:**
- Modify: `apps/control-cli/src/main.ts`
- Modify: `apps/control-cli/test/setup.test.ts`
- Modify: `apps/macos/Sources/MenuBarApp/ControlClient.swift`
- Modify: `apps/macos/Sources/MenuBarApp/main.swift`
- Modify: `apps/macos/Tests/MenuBarAppTests/ControlClientTests.swift`

- [x] Write failing tests for mode query/update and exact native menu arguments.
- [x] Run Vitest and Swift focused tests and confirm failures.
- [x] Implement atomic preference writes, three checkmarked choices, and a browser OAuth command.
- [x] Re-run focused tests and builds.

### Task 4: Verification and installation

- [x] Run workspace tests, typecheck, build, Swift tests, plugin validation, and `git diff --check`.
- [ ] Install the verified build, authorize the user token if still absent, set `smart`, and verify status without printing secrets.
- [ ] Commit only the scoped implementation and documentation.
