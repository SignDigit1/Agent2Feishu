# Existing Task Reply Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send only new completed replies from Codex tasks that existed before plugin loading.

**Architecture:** Add a small App Server state poller to `DesktopOutboundOrchestrator`. It uses a process-start watermark, reads only recently updated VS Code tasks with turns included, and feeds completed final assistant messages into the existing Stop delivery path so group creation, cards, redaction, retries, and Turn-ID idempotency remain unchanged.

**Tech Stack:** TypeScript, Codex App Server JSON-RPC, SQLite-backed outbound idempotency, Vitest.

## Global Constraints

- Do not backfill replies completed before the bridge observer starts.
- Do not change Feishu permissions, setup UI, message formatting, inbound handling, or group lifecycle behavior.
- Poll and Hook delivery must share the existing thread ID plus turn ID idempotency identity.

---

### Task 1: Observe new replies from existing tasks

**Files:**
- Modify: `apps/bridge/src/orchestrator.ts`
- Modify: `apps/bridge/src/main.ts`
- Test: `apps/bridge/test/desktop-outbound.test.ts`
- Test: `apps/bridge/test/main.test.ts`

**Interfaces:**
- Consumes: `CodexAppServer.listThreads(...)`, `CodexAppServer.readThread(threadId, true)`, and the existing `DesktopOutboundOrchestrator.onHook(...)` Stop path.
- Produces: `DesktopOutboundOrchestrator.reconcileExistingTaskReplies(): Promise<void>` and turn-bearing `DesktopThread` values from the production reader.

- [ ] **Step 1: Write failing observer tests**

Add tests proving that a reply completed before the observer watermark is ignored, a later completed final assistant reply on an old task creates one group/card, and polling the same `threadId + turnId` after Hook delivery produces no duplicate.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `pnpm exec vitest run apps/bridge/test/desktop-outbound.test.ts -t "existing task"`

Expected: FAIL because `reconcileExistingTaskReplies` and turn-bearing reader data are not implemented.

- [ ] **Step 3: Implement the minimal observer**

Extend the reader DTO with `updatedAt` and completed turns, add an injectable clock and a five-second unref'd observer timer, list active VS Code tasks ordered by `updated_at desc`, ignore turns completed before the process watermark, extract only `final_answer` or legacy phase-less agent messages, and pass each candidate through `onHook({ event: "Stop", sessionId, turnId, lastAssistantMessage, ... })`.

- [ ] **Step 4: Wire production turn reads**

Pass `includeTurns: true` to `CodexAppServer.readThread`, preserve `updatedAt`, turn status/timestamps, and agent-message phase/text in `desktopThread(...)`, without changing other App Server notification handling.

- [ ] **Step 5: Verify GREEN and regression safety**

Run:

```bash
pnpm exec vitest run apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/main.test.ts
pnpm typecheck
pnpm build
git diff --check
```

Expected: all commands exit 0; no duplicate delivery and no historical backfill.

- [ ] **Step 6: Install and verify the local runtime**

Run the existing plugin installer, confirm the LaunchAgent is running, and verify the bridge retains an established Feishu connection without printing credentials or phone data.

- [ ] **Step 7: Commit**

```bash
git add apps/bridge/src/orchestrator.ts apps/bridge/src/main.ts apps/bridge/test/desktop-outbound.test.ts apps/bridge/test/main.test.ts docs/superpowers/plans/2026-08-14-existing-task-reply-sync.md
git commit -m "fix: sync new replies from existing Codex tasks"
```
