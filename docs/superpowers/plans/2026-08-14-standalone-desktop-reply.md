# Standalone Desktop Reply Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send a Codex desktop reply as one standalone Feishu rich card when no real source message exists, without emitting the “Codex 已完成本轮任务。” placeholder.

**Architecture:** Keep the existing reply-card stream and durable card delivery records. Add a standalone `message.create` transport target alongside the existing `message.reply` target; the desktop orchestrator selects standalone delivery only when no durable prompt/request message exists.

**Tech Stack:** TypeScript, Vitest, `@larksuiteoapi/node-sdk`, SQLite-backed `SyncStore`, pnpm workspace.

## Global Constraints

- Do not send, recall, or retain the placeholder text `Codex 已完成本轮任务。`.
- Preserve reply-to-source behavior for real Codex prompts and Feishu-originated messages.
- Preserve stable UUID idempotency, reply-card recovery, CardKit fallback, naming, archive, permissions, and redaction behavior.
- Do not add permissions, dependencies, configuration, or unrelated refactors.

---

### Task 1: Standalone reply-card delivery

**Files:**
- Modify: `apps/bridge/src/orchestrator.ts`
- Modify: `apps/bridge/src/feishu-outbound.ts`
- Modify: `packages/feishu/src/cards/stream-controller.ts`
- Test: `apps/bridge/test/desktop-outbound.test.ts`
- Test: `apps/bridge/test/feishu-outbound.test.ts`
- Test: `packages/feishu/test/stream-controller.test.ts`

**Interfaces:**
- Consumes: existing `DesktopOutboundSender`, `ReplyStream`, `ReplyTransport`, durable outbound intent and reply-card delivery APIs.
- Produces: `DesktopOutboundSender.createReplyStream({ chatId, turnId, sourceMessageId: string | null, idempotencyKey })`; `ReplyStreamOptions.sourceMessageId: string | null` plus `chatId?: string`; `ReplyTransportRequest` support for UUID-fenced `message.create` interactive/post envelopes.

- [ ] **Step 1: Write failing orchestration and sender tests**

Change the no-prompt Stop test to assert that no `sendDesktopRequest` call occurs and that `createReplyStream` receives `sourceMessageId: null` with the mapped `chatId`. Add an official sender test that appends/finishes a null-source stream and asserts `im.v1.message.create` receives an interactive card for the target chat while `im.v1.message.reply` is not called.

```ts
expect(feishu.requests).toEqual([]);
expect(feishu.replyTargets).toEqual([{ chatId: "oc-1", sourceMessageId: null }]);

expect(reply).not.toHaveBeenCalled();
expect(messageCreate).toHaveBeenCalledWith(expect.objectContaining({
  data: expect.objectContaining({ receive_id: "oc-1", msg_type: "interactive", uuid: expect.any(String) }),
  params: { receive_id_type: "chat_id" },
}));
```

- [ ] **Step 2: Run the focused tests and verify RED**

Run:

```bash
pnpm exec vitest run apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/feishu-outbound.test.ts
```

Expected: FAIL because the orchestrator still sends the placeholder and `sourceMessageId` cannot be null.

- [ ] **Step 3: Write failing transport tests**

Add one standalone interactive-card test and one CardKit-to-post fallback test. Both must assert `operation: "message.create"`, target `receive_id`, `receive_id_type: "chat_id"`, and a stable UUID; neither may emit `message.reply`.

```ts
const stream = new ReplyStream({
  transport,
  sourceMessageId: null,
  chatId: "oc-1",
  replyUuid: "reply-key",
});
await stream.append("Standalone reply");
await stream.finish();
expect(transport.requests.some((request) => request.operation === "message.create")).toBe(true);
```

- [ ] **Step 4: Run the transport test and verify RED**

Run:

```bash
pnpm exec vitest run packages/feishu/test/stream-controller.test.ts -t "standalone"
```

Expected: FAIL because `ReplyStream` and `ReplyTransportRequest` only support `message.reply`.

- [ ] **Step 5: Implement the minimal standalone transport path**

In `stream-controller.ts`, add a `MessageCreateEnvelope`, `message.create` request variant, official SDK dispatch, interactive/post envelope builders, and target selection. Require exactly one usable target at runtime: non-empty `sourceMessageId`, or non-empty `chatId` when `sourceMessageId` is null. Use the existing reply UUID namespace for `message.create` so retries remain idempotent.

In `feishu-outbound.ts`, pass both `chatId` and nullable `sourceMessageId` into `ReplyStream`.

In `orchestrator.ts`, change `sourceMessageId` to nullable, remove `#sendSyntheticRequest`, and pass null directly when `#sendDeferredRequest` finds no real prompt.

- [ ] **Step 6: Run focused tests and verify GREEN**

Run:

```bash
pnpm exec vitest run packages/feishu/test/stream-controller.test.ts apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/feishu-outbound.test.ts apps/bridge/test/inbound-runner.test.ts
```

Expected: PASS; desktop no-prompt delivery uses standalone create while prompt and Feishu inbound paths still reply to their source messages.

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
git add apps/bridge/src/orchestrator.ts apps/bridge/src/feishu-outbound.ts packages/feishu/src/cards/stream-controller.ts apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/feishu-outbound.test.ts packages/feishu/test/stream-controller.test.ts
git commit -m "fix: send standalone Codex reply cards"
```
