# Live Desktop Input Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Immediately mirror PC-submitted text into an existing Feishu task group, show a processing reply card, and update that card with the final Codex reply.

**Architecture:** Admit the generated `turn/started` App Server notification through the existing production notification lifecycle. The desktop orchestrator converts its `userMessage` into the same durable prompt/request identities used by Hooks, starts a persisted reply card, and lets the existing final-reply path recover and update it; polling parses the same input as a fallback.

**Tech Stack:** TypeScript, Vitest, Codex App Server JSON-RPC, Feishu CardKit, SQLite-backed `SyncStore`, pnpm workspace.

## Global Constraints

- Existing active mappings receive input immediately; an unmapped task still creates its group only on the first Codex reply.
- Only non-empty `userMessage.content` text entries are mirrored; attachments and non-text content are out of scope.
- Hook, notification, and polling delivery must share durable idempotency and never duplicate the input message or processing card.
- Final replies update the persisted processing card; permissions, naming, archive, access-mode, approval, and redaction behavior remain unchanged.
- Do not add dependencies, configuration, permissions, or unrelated refactors.

---

### Task 1: Real-time desktop input and processing card

**Files:**
- Modify: `packages/codex/src/app-server.ts`
- Test: `packages/codex/test/app-server.test.ts`
- Modify: `apps/bridge/src/main.ts`
- Test: `apps/bridge/test/main.test.ts`
- Modify: `apps/bridge/src/orchestrator.ts`
- Test: `apps/bridge/test/desktop-outbound.test.ts`
- Test: `apps/bridge/test/feishu-outbound.test.ts`

**Interfaces:**
- Consumes: generated `TurnStartedNotification`, `DesktopOutboundSender.createReplyStream`, `DesktopOutboundSender.updateStage`, existing prompt/request/reply intent keys, and reply-card delivery persistence.
- Produces: `CodexNotification` support for `turn/started`; `DesktopOutboundOrchestrator.onNotification(notification: unknown): Promise<void>`; desktop turn item support for `userMessage` text content.

- [ ] **Step 1: Write failing App Server and production-routing tests**

Extend the stable-notification test with a generated-shaped `turn/started` payload and assert it is forwarded. In the production composition test, provide an orchestrator spy and assert the admitted notification is awaited through `running.orchestrator.onNotification` before inbound and approval handlers.

```ts
fake.emitLine({
  method: "turn/started",
  params: { threadId: "thr-1", turn: startedTurn },
});
expect(notifications.map(({ method }) => method)).toContain("turn/started");

expect(orchestrator.onNotification).toHaveBeenCalledWith(notification);
```

- [ ] **Step 2: Run the notification tests and verify RED**

Run:

```bash
pnpm exec vitest run packages/codex/test/app-server.test.ts apps/bridge/test/main.test.ts -t "turn/started|production.*notification"
```

Expected: FAIL because the App Server facade filters `turn/started` and production does not route notifications to the desktop orchestrator.

- [ ] **Step 3: Write failing orchestrator tests**

Add tests that demonstrate:

1. A mapped `turn/started` text input sends one desktop request immediately and starts one processing card referencing that message.
2. Final polling recovers that card and updates it without another visible card.
3. Repeated Hook/notification/poll observations do not duplicate request or processing delivery.
4. An unmapped `turn/started` does not create a group.
5. Polling an in-progress turn with `userMessage` performs the same input/processing behavior when realtime notification was missed.

Use generated-shaped input:

```ts
{
  method: "turn/started",
  params: {
    threadId: "thr-1",
    turn: {
      id: "turn-1",
      status: "inProgress",
      startedAt: 2_001,
      completedAt: null,
      items: [{
        type: "userMessage",
        id: "user-1",
        clientId: null,
        content: [{ type: "text", text: "Fix Bluetooth", text_elements: [] }],
      }],
    },
  },
}
```

Assert literal visible behavior:

```ts
expect(feishu.requests).toEqual([{ chatId: "oc-1", turnId: "turn-1", text: "Fix Bluetooth" }]);
expect(feishu.replyTargets).toEqual([{ chatId: "oc-1", sourceMessageId: "om-1" }]);
expect(feishu.stages).toEqual([{ chatId: "oc-1", turnId: "turn-1", label: "正在处理" }]);
```

- [ ] **Step 4: Run orchestrator tests and verify RED**

Run:

```bash
pnpm exec vitest run apps/bridge/test/desktop-outbound.test.ts -t "turn/started|in-progress"
```

Expected: FAIL because `DesktopTurn` drops `userMessage`, no realtime notification handler exists, and polling only handles completed agent messages.

- [ ] **Step 5: Implement the minimal realtime and fallback paths**

In `app-server.ts`, add `turn/started` to the explicitly admitted notification type and set.

In `main.ts`, preserve `userMessage` text content in `desktopThread()` and route every admitted App Server notification through `running.orchestrator.onNotification()` inside the existing notification gate/drain promise before other consumers.

In `orchestrator.ts`:

- represent agent and user items as a discriminated union;
- extract and join non-empty text input entries with newlines;
- on mapped `turn/started`, record/send the prompt with existing keys, then claim `desktop-processing:<thread>:<turn>`, create a reply stream using the real request message id, and call `updateStage(..., "正在处理")`;
- skip Feishu-origin turns and unmapped tasks;
- scan both in-progress and completed turns for unsent user input during polling, without treating an in-progress `updatedAt` as terminal;
- retain the existing completed assistant-message path so it recovers the visible processing card by turn id.

- [ ] **Step 6: Run focused tests and verify GREEN**

Run:

```bash
pnpm exec vitest run packages/codex/test/app-server.test.ts apps/bridge/test/main.test.ts apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/feishu-outbound.test.ts
pnpm --filter @codex-feishu/codex typecheck
pnpm --filter @codex-feishu/bridge typecheck
```

Expected: PASS; notifications are admitted and drained, mapped input appears before a processing card, final output reuses it, and duplicates remain suppressed.

- [ ] **Step 7: Verify the workspace**

Run:

```bash
pnpm test
pnpm typecheck
pnpm build
git diff --check
```

Expected: all commands exit 0 with no new warnings.

- [ ] **Step 8: Commit**

```bash
git add packages/codex/src/app-server.ts packages/codex/test/app-server.test.ts apps/bridge/src/main.ts apps/bridge/test/main.test.ts apps/bridge/src/orchestrator.ts apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/feishu-outbound.test.ts
git commit -m "feat: sync live desktop inputs to Feishu"
```
