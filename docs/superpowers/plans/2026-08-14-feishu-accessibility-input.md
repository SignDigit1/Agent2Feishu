# Feishu Accessibility Input Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver an admitted Feishu text message immediately into the exact idle Codex desktop task when the desktop client owns that task's writer.

**Architecture:** A small native Swift executable opens `codex://threads/<threadId>`, activates Codex, and uses macOS Accessibility to fill and submit the composer without touching the clipboard. SQLite fences each UI delivery before the external action, while the existing Hook/App Server observation path binds the resulting desktop turn to the original Feishu message and suppresses a duplicate mirrored prompt.

**Tech Stack:** Swift 6/AppKit/ApplicationServices, TypeScript 6, SQLite/better-sqlite3, Vitest 4, XCTest, pnpm workspace.

## Global Constraints

- Only use UI delivery after an idle read followed by the exact `already has an active writer` resume conflict.
- Never target a task by display name; navigate only with `codex://threads/<threadId>`.
- Never read or modify the clipboard.
- Locked screen, missing Accessibility authorization, busy composer, missing controls, and deterministic helper failures keep the input pending.
- An issued-but-unconfirmed UI action becomes `needs_confirmation` and is never replayed automatically.
- Text-only in this change; attachment UI delivery is out of scope.
- Existing Feishu admission, history polling, permissions, approvals, notification policy, cards, naming, and archive behavior remain unchanged.

---

### Task 1: Native Codex Accessibility sender

**Files:**
- Modify: `apps/macos/Package.swift`
- Create: `apps/macos/Sources/AccessibilityInput/AccessibilityInput.swift`
- Create: `apps/macos/Sources/AccessibilityInputCLI/main.swift`
- Create: `apps/macos/Tests/AccessibilityInputTests/AccessibilityInputTests.swift`
- Modify: `apps/installer/src/main.ts`
- Modify: `apps/installer/test/launch-agent.test.ts`

**Interfaces:**
- Consumes stdin JSON `{ "threadId": string, "text": string }`.
- Produces exactly one stdout JSON result: `{ "status": "sent" | "retryable" | "ambiguous", "reason": string }`.
- Installs the executable at the stable path `~/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ui-send`.

- [ ] **Step 1: Write failing Swift behavior tests**

Use injected `WorkspaceOpening`, `AccessibilityTrustChecking`, `SessionLockChecking`, and `ComposerControlling` fakes. Cover the exact deep link, missing authorization, locked screen, missing/busy composer, successful AX value set plus AX press, timeout, and an error after press returning `ambiguous`. Assert that no collaborator exposes or consumes clipboard data.

```swift
func testSendsOnlyAfterOpeningExactThreadAndFindingWritableComposer() async throws {
    let result = await sender.send(.init(threadId: "thr-1", text: "from Feishu"))
    XCTAssertEqual(openedURL, URL(string: "codex://threads/thr-1"))
    XCTAssertEqual(composer.assignedText, "from Feishu")
    XCTAssertEqual(composer.pressCount, 1)
    XCTAssertEqual(result, .sent)
}
```

- [ ] **Step 2: Run the Swift tests to verify RED**

Run: `swift test --package-path apps/macos --filter AccessibilityInputTests`

Expected: FAIL because `AccessibilityInput` and its target do not exist.

- [ ] **Step 3: Implement the minimal native sender**

Implement `AccessibilityInputSender` with a five-second monotonic deadline. Use `CGSessionCopyCurrentDictionary` for lock state, `AXIsProcessTrustedWithOptions` for the one-time system prompt, `NSWorkspace.shared.open` for the deep link, `NSRunningApplication.activate` for foreground activation, `AXUIElementSetAttributeValue` for composer text, and `AXUIElementPerformAction(..., kAXPressAction)` for send. Treat failures before AX press as `retryable`; treat failure after AX press as `ambiguous`. The CLI must decode stdin and emit only the fixed JSON result.

- [ ] **Step 4: Add the executable to packaging and verify GREEN**

Add library/executable/test targets to `Package.swift`, add `uiSender` to `runtimeArtifactPaths`, copy it to both the version bundle and the stable `bin` path, and assert those paths in the installer test.

Run:

```bash
swift test --package-path apps/macos --filter AccessibilityInputTests
pnpm exec vitest run apps/installer/test/launch-agent.test.ts
```

Expected: PASS.

- [ ] **Step 5: Commit the native sender**

```bash
git add apps/macos apps/installer/src/main.ts apps/installer/test/launch-agent.test.ts
git commit -m "feat: add native Codex accessibility sender"
```

---

### Task 2: Durable UI-delivery state machine

**Files:**
- Modify: `packages/core/src/store/schema.ts`
- Modify: `packages/core/src/store/store.ts`
- Modify: `packages/core/src/queue.ts`
- Modify: `packages/core/test/store.test.ts`
- Modify: `packages/core/test/queue.test.ts`

**Interfaces:**
- Produces `SyncStore.claimPendingInputForUi(...)`, `resetPendingInputFromUi(...)`, `markPendingInputUiIssued(...)`, `markPendingInputUiNeedsConfirmation(...)`, and `bindUiInputTurn(...)`.
- `bindUiInputTurn` atomically matches `threadId + SHA-256(prompt)` and writes `feishu-origin:<turnId>` before desktop prompt mirroring.

- [ ] **Step 1: Write failing schema and transaction tests**

Add schema v16 coverage and real two-connection SQLite tests for:

```ts
const claim = store.claimPendingInputForUi({ threadId: "thr-1", messageId: "om-1", ownerToken: "owner-a", now: 1 });
expect(claim?.state).toBe("ui_issuing");
expect(peer.claimPendingInputForUi({ threadId: "thr-1", messageId: "om-1", ownerToken: "owner-b", now: 2 })).toBeNull();
```

Also prove deterministic reset returns the exact row to FIFO `pending`, issued recovery becomes `needs_confirmation`, and exact prompt binding creates one `feishu-origin:<turnId>` while wrong thread/text cannot bind.

- [ ] **Step 2: Run the store tests to verify RED**

Run:

```bash
pnpm exec vitest run packages/core/test/store.test.ts packages/core/test/queue.test.ts -t "UI input"
```

Expected: FAIL because schema v16 and the UI-delivery APIs are missing.

- [ ] **Step 3: Implement schema v16 and atomic APIs**

Add a `ui_input_deliveries` table keyed by `message_id`, storing `thread_id`, a domain-separated SHA-256 prompt fingerprint, state (`ui_issuing`, `ui_issued`, `needs_confirmation`, `completed`), owner token, timestamps, and optional turn ID. Claim the exact `pending_inputs` row and insert the delivery within one immediate transaction. Reset deletes the delivery and restores the row to `pending`; issued rows survive restart and are changed to `needs_confirmation`, not replayed. Binding must compare the fingerprint in SQLite and atomically insert the existing `feishu-origin` payload for the original inbound intent.

- [ ] **Step 4: Run core tests and typecheck to verify GREEN**

Run:

```bash
pnpm exec vitest run packages/core/test/store.test.ts packages/core/test/queue.test.ts
pnpm --filter @codex-feishu/core typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit the durable state machine**

```bash
git add packages/core
git commit -m "feat: persist accessibility input delivery"
```

---

### Task 3: Bridge integration and exact desktop-turn binding

**Files:**
- Create: `apps/bridge/src/macos-ui-delivery.ts`
- Create: `apps/bridge/test/macos-ui-delivery.test.ts`
- Modify: `apps/bridge/src/inbound-runner.ts`
- Modify: `apps/bridge/test/feishu-inbound.test.ts`
- Modify: `apps/bridge/src/orchestrator.ts`
- Modify: `apps/bridge/test/desktop-outbound.test.ts`
- Modify: `apps/bridge/src/main.ts`
- Modify: `apps/bridge/test/main.test.ts`

**Interfaces:**
- Produces `MacOsUiDelivery.send({ threadId, text }): Promise<"sent" | "retryable" | "ambiguous">`.
- Extends `InboundRunnerOptions` with an injected UI-delivery facade.
- Adds a single pre-dispatch call that binds an observed `UserPromptSubmit` or `turn/started` to a pending UI delivery before desktop mirroring.

- [ ] **Step 1: Write failing helper-process tests**

Test JSON-through-stdin, fixed executable path, timeout/termination, stdout shape validation, no message text in argv/logs, and mapping native statuses to typed results.

- [ ] **Step 2: Run helper tests to verify RED**

Run: `pnpm exec vitest run apps/bridge/test/macos-ui-delivery.test.ts`

Expected: FAIL because `macos-ui-delivery.ts` is missing.

- [ ] **Step 3: Implement the minimal TypeScript helper adapter**

Spawn the stable helper with no message arguments, write one JSON line to stdin, close stdin, require a zero exit and strict result JSON, enforce a six-second deadline, and never include stdout/stderr or input text in user-facing errors.

- [ ] **Step 4: Write failing active-writer and origin-binding tests**

Cover these exact behaviors:

```ts
codex.resumeThread.mockRejectedValue(activeWriterError);
await runner.onMessage(message("om-ui", "from Feishu"));
expect(ui.send).toHaveBeenCalledWith({ threadId: "thr-1", text: expect.stringContaining("from Feishu") });
expect(store.claimNextInput("thr-1")).toBeNull();
```

- A true active turn still enters the existing safe-point FIFO and never invokes Accessibility.
- Attachments never invoke Accessibility.
- Retryable native failure restores the FIFO row.
- Ambiguous native result becomes `needs_confirmation`.
- Matching `UserPromptSubmit`/`turn/started` binds `feishu-origin:<turnId>` before `DesktopOutboundOrchestrator` sends a desktop request, so the original Feishu text is not duplicated.
- A different prompt or thread cannot consume the pending UI origin.

- [ ] **Step 5: Run bridge tests to verify RED**

Run:

```bash
pnpm exec vitest run apps/bridge/test/feishu-inbound.test.ts apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/main.test.ts -t "Accessibility|UI input"
```

Expected: FAIL because the runner, orchestrator, and production composition lack UI delivery.

- [ ] **Step 6: Implement active-writer routing and pre-mirror binding**

Queue the exact input durably first, claim it for UI, invoke the helper, and settle according to the typed result. Before either Hook `UserPromptSubmit` or App Server `turn/started` is mirrored, call `bindUiInputTurn`; if it binds, follow the existing Feishu-origin suppression path. Wire the production helper after Hook IPC ownership is acquired and drain it during shutdown before closing Store.

- [ ] **Step 7: Verify bridge GREEN and lifecycle behavior**

Run:

```bash
pnpm exec vitest run apps/bridge/test/macos-ui-delivery.test.ts apps/bridge/test/feishu-inbound.test.ts apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/main.test.ts
pnpm --filter @codex-feishu/bridge typecheck
```

Expected: PASS with no unhandled process, timer, or shutdown warnings.

- [ ] **Step 8: Commit bridge integration**

```bash
git add apps/bridge
git commit -m "feat: deliver Feishu input through Codex UI"
```

---

### Task 4: Full verification, installation, and real acceptance

**Files:**
- Modify only if verification exposes a scoped defect in files already listed above.

- [ ] **Step 1: Run complete automated verification**

```bash
pnpm test
pnpm typecheck
pnpm build
swift test --package-path apps/macos
git diff --check
```

Expected: all commands exit 0.

- [ ] **Step 2: Install the new local runtime**

Run the existing installer. If its known `launchctl` bootstrap returns I/O error after publishing, bootstrap the existing bridge/menu plists individually and verify both installed version and bridge PID without changing installer scope.

- [ ] **Step 3: Request Accessibility permission once**

Trigger one queued text delivery, let macOS show the Accessibility prompt, and have the user enable the stable `codex-feishu-ui-send` helper in System Settings. Do not request Screen Recording, Input Monitoring, or clipboard access.

- [ ] **Step 4: Perform real end-to-end acceptance**

With an idle mapped Codex task open, send one new owner `@机器人` text message in its Feishu group. Verify: exact task opens, input text appears once, Codex starts one turn, the original Feishu message is not mirrored a second time, the existing processing state appears, and the final reply updates normally. Inspect only redacted counts/states, never message content or credentials.

- [ ] **Step 5: Commit any scoped acceptance fix and confirm clean tree**

```bash
git status --short
git log -4 --oneline
```

Expected: clean tracked worktree and the three implementation commits above (plus at most one narrowly scoped acceptance-fix commit).

## Self-review

- Spec coverage: exact thread navigation, foreground activation, no clipboard, lock/permission/busy failures, durable ambiguity, text-only scope, duplicate suppression, lifecycle drain, packaging, and real acceptance each have an explicit task.
- Placeholder scan: no deferred implementation placeholders remain.
- Type consistency: the native status union maps one-to-one to the TypeScript adapter; Store APIs consistently use `threadId`, `messageId`, `ownerToken`, and exact prompt fingerprint binding.
