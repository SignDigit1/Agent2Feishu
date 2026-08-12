# Codex Feishu Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and locally install a Codex plugin that maps each desktop Codex thread to one Feishu group, mirrors desktop prompts and replies, and accepts owner-only `@bot` input back into the same thread.

**Architecture:** A TypeScript bridge daemon owns SQLite state, a Feishu Channel SDK WebSocket connection, and a stdio Codex App Server client. Plugin-bundled hooks send desktop lifecycle events to the daemon through a local Unix socket; a small Swift package supplies Keychain access and a macOS menu-bar status app. The plugin source and repo-local marketplace remain in this Git repository; installation writes only runtime artifacts under `~/Library/Application Support/Codex Feishu Sync` and user-level launch agents.

**Tech Stack:** Node.js 20.20.2, pnpm 11.15.1, TypeScript 6.0.3, Vitest 4.1.10, `@larksuiteoapi/node-sdk` 1.73.0, `better-sqlite3` 13.0.3, Zod 4.4.3, Swift 6.3.3, macOS 26, Codex App Server 0.147.x stable JSON-RPC surface.

## Global Constraints

- Source stays in this local Git repository; do not create or push a remote.
- Plugin name is exactly `codex-feishu-sync` and the manifest lives at `plugins/codex-feishu-sync/.codex-plugin/plugin.json`.
- Use the repo-local marketplace at `.agents/plugins/marketplace.json`; install it explicitly with `codex plugin marketplace add`.
- Do not parse Codex transcript JSONL or directly modify Codex databases.
- Use `codex app-server` over stdio; do not expose App Server WebSocket or a public port.
- Feishu uses WebSocket long connection; do not deploy a webhook, tunnel, Cloudflare preview, or public callback server.
- Store App credentials only in macOS Keychain; never place secrets in Git, SQLite, plist arguments, logs, or process arguments.
- Only the bound owner `open_id` and explicit group `@bot` messages can start work.
- New projects default to `workspace-write`; full access requires a second confirmation.
- Never upload the repository, complete diffs, complete terminal output, system prompts, reasoning content, environment variables, or absolute local paths.
- First reply creates the group; do not backfill old history.
- Archive synchronization changes only the group name; it sends no archive message and does not mark the Feishu conversation “completed.”
- Per inbound message: at most 5 attachments, each at most 20 MiB; reject before starting a Codex turn when exceeded.
- Card/post transport budget is 30 KB; split on semantic boundaries and never break fenced code blocks.
- Every implementation task follows red-green-refactor and ends with a local commit.

---

## File Map

### Repository and plugin packaging

- `package.json`: workspace scripts and pinned developer dependencies.
- `pnpm-workspace.yaml`: includes `apps/*` and `packages/*`.
- `tsconfig.base.json`: strict shared TypeScript settings.
- `vitest.workspace.ts`: test projects for all TypeScript packages.
- `.gitignore`: excludes runtime state, generated build output, credentials, and Swift build output.
- `.agents/plugins/marketplace.json`: repo-local marketplace entry.
- `plugins/codex-feishu-sync/.codex-plugin/plugin.json`: validated plugin manifest.
- `plugins/codex-feishu-sync/hooks/hooks.json`: lifecycle hooks discovered by Codex.
- `plugins/codex-feishu-sync/skills/codex-feishu-sync/SKILL.md`: setup, status, pause, robot replacement, and diagnostics workflow.
- `plugins/codex-feishu-sync/scripts/install.sh`: delegates to the built installer without embedding secrets.

### Core package

- `packages/core/src/contracts.ts`: shared branded IDs, event DTOs, policies, and state enums.
- `packages/core/src/naming.ts`: project/thread/group naming rules.
- `packages/core/src/redaction.ts`: outbound and log redaction.
- `packages/core/src/split-markdown.ts`: 30 KB semantic content splitting.
- `packages/core/src/store/schema.ts`: SQLite migrations.
- `packages/core/src/store/store.ts`: transactional repositories and idempotency APIs.
- `packages/core/src/queue.ts`: per-thread ordered safe-point queue.

### Codex package

- `packages/codex/src/generated/`: generated TypeScript schema for the installed Codex version.
- `packages/codex/src/json-rpc-client.ts`: newline JSON-RPC stdio transport.
- `packages/codex/src/app-server.ts`: typed thread, turn, interrupt, and approval facade.
- `packages/codex/src/hook-event.ts`: validates hook stdin and builds daemon requests/responses.
- `packages/codex/src/compatibility.ts`: stable-method capability probe and fallback mode.

### Feishu package

- `packages/feishu/src/channel.ts`: official Channel SDK connection and event normalization.
- `packages/feishu/src/policy.ts`: owner, group mapping, mention, staleness, and media limits.
- `packages/feishu/src/groups.ts`: create/update group with idempotency.
- `packages/feishu/src/cards/reply-card.ts`: reply-card JSON 2.0 state renderer.
- `packages/feishu/src/cards/approval-card.ts`: approval and permission cards.
- `packages/feishu/src/cards/stream-controller.ts`: throttled monotonic card updates and post fallback.
- `packages/feishu/src/media.ts`: bounded attachment download and cleanup.

### Daemon and local clients

- `apps/bridge/src/main.ts`: process entry point and graceful shutdown.
- `apps/bridge/src/orchestrator.ts`: cross-adapter lifecycle state machine.
- `apps/bridge/src/ipc/server.ts`: authenticated Unix-socket JSONL server.
- `apps/bridge/src/ipc/protocol.ts`: hook/control IPC schemas.
- `apps/bridge/src/credentials.ts`: Keychain-helper client.
- `apps/bridge/src/runtime-paths.ts`: Application Support paths without hard-coded usernames.
- `apps/hook-client/src/main.ts`: fast hook stdin-to-IPC client with valid Hook JSON output.
- `apps/control-cli/src/main.ts`: status, pause, project, setup, replace-bot, and diagnostics commands.
- `apps/installer/src/main.ts`: build/install/uninstall/launch-agent and marketplace workflow.

### macOS native package

- `apps/macos/Package.swift`: products `CodexFeishuMenu` and `codex-feishu-keychain`.
- `apps/macos/Sources/KeychainCLI/main.swift`: Security.framework credential CLI using stdin/stdout.
- `apps/macos/Sources/MenuBarApp/main.swift`: status-bar app and menus.
- `apps/macos/Sources/MenuBarApp/ControlClient.swift`: invokes the control CLI and parses status JSON.

---

## Phase 1 — Packaging, State, and Codex Compatibility

### Task 1: Scaffold the workspace and validated Codex plugin

**Files:**
- Create: `package.json`
- Create: `pnpm-workspace.yaml`
- Create: `tsconfig.base.json`
- Create: `vitest.workspace.ts`
- Create: `.gitignore`
- Create: `.agents/plugins/marketplace.json`
- Create: `plugins/codex-feishu-sync/.codex-plugin/plugin.json`
- Create: `plugins/codex-feishu-sync/hooks/hooks.json`
- Create: `plugins/codex-feishu-sync/skills/codex-feishu-sync/SKILL.md`
- Create: `plugins/codex-feishu-sync/scripts/install.sh`
- Test: `tests/plugin-manifest.test.ts`

**Interfaces:**
- Consumes: approved design specification.
- Produces: plugin root `plugins/codex-feishu-sync`, workspace scripts `build`, `test`, `lint`, and `validate:plugin`.

- [ ] **Step 1: Write a failing manifest contract test**

```ts
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("plugin packaging", () => {
  it("uses one stable plugin name and the default hooks discovery path", async () => {
    const manifest = JSON.parse(await readFile("plugins/codex-feishu-sync/.codex-plugin/plugin.json", "utf8"));
    const hooks = JSON.parse(await readFile("plugins/codex-feishu-sync/hooks/hooks.json", "utf8"));
    expect(manifest.name).toBe("codex-feishu-sync");
    expect(manifest.version).toMatch(/^0\.1\.0/);
    expect(manifest.hooks).toBeUndefined();
    expect(Object.keys(hooks.hooks)).toEqual(expect.arrayContaining(["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]));
  });
});
```

- [ ] **Step 2: Run the test and verify the workspace is absent**

Run: `pnpm exec vitest run tests/plugin-manifest.test.ts`

Expected: FAIL because `package.json` and the plugin manifest do not exist.

- [ ] **Step 3: Use the plugin-creator scaffold, then replace generated metadata with approved values**

Run:

```bash
python3 $HOME/.codex/skills/.system/plugin-creator/scripts/create_basic_plugin.py codex-feishu-sync \
  --path "$PWD/plugins" \
  --with-skills --with-hooks --with-scripts --with-assets \
  --with-marketplace \
  --marketplace-path "$PWD/.agents/plugins/marketplace.json"
```

Create root `package.json` with exact development versions:

```json
{
  "name": "codex-feishu-sync-workspace",
  "private": true,
  "packageManager": "pnpm@11.15.1",
  "engines": { "node": ">=20.20.2" },
  "scripts": {
    "build": "pnpm -r build",
    "test": "vitest run",
    "typecheck": "pnpm -r typecheck",
    "validate:plugin": "python3 $HOME/.codex/skills/.system/plugin-creator/scripts/validate_plugin.py plugins/codex-feishu-sync"
  },
  "devDependencies": {
    "@types/node": "26.2.0",
    "tsup": "8.5.1",
    "tsx": "4.23.12",
    "typescript": "6.0.3",
    "vitest": "4.1.10"
  }
}
```

Set hook commands to the stable installed wrapper path, for example:

```json
{
  "description": "Sync Codex desktop lifecycle events to the local Feishu bridge.",
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "\"$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-hook\"", "timeout": 2 }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "\"$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-hook\"", "timeout": 3 }] }]
  }
}
```

Include `SessionStart`, `PostToolUse`, and `SessionEnd` entries using the same command; `SessionEnd` timeout must be at most 3 seconds.

- [ ] **Step 4: Install dependencies and run packaging validation**

Run: `pnpm install && pnpm exec vitest run tests/plugin-manifest.test.ts && pnpm validate:plugin`

Expected: test PASS and validator reports a valid plugin with no placeholder text.

- [ ] **Step 5: Commit the scaffold**

```bash
git add package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json vitest.workspace.ts .gitignore .agents plugins tests
git commit -m "chore: scaffold Codex Feishu sync plugin"
```

### Task 2: Define shared contracts, naming, redaction, and semantic splitting

**Files:**
- Create: `packages/core/package.json`
- Create: `packages/core/src/contracts.ts`
- Create: `packages/core/src/naming.ts`
- Create: `packages/core/src/redaction.ts`
- Create: `packages/core/src/split-markdown.ts`
- Test: `packages/core/test/naming.test.ts`
- Test: `packages/core/test/redaction.test.ts`
- Test: `packages/core/test/split-markdown.test.ts`

**Interfaces:**
- Consumes: none.
- Produces: `AccessMode`, `HookEnvelope`, `InboundFeishuMessage`, `ReplyState`, `expectedChatName()`, `redactForFeishu()`, and `splitMarkdownByBudget()`.

- [ ] **Step 1: Write failing behavior tests**

```ts
expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: false })).toBe("harness | 修复蓝牙");
expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: true })).toBe("[已归档] harness | 修复蓝牙");
expect(redactForFeishu("see /Users/alice/work/a.ts and token=secret")).toBe("see a.ts and token=[REDACTED]");
const chunks = splitMarkdownByBudget("```ts\n" + "x".repeat(200) + "\n```\n\nDone", 180);
expect(chunks.join("\n\n")).toContain("```ts");
expect(chunks.every((chunk) => Buffer.byteLength(chunk) <= 180)).toBe(true);
```

- [ ] **Step 2: Run the focused tests and verify failure**

Run: `pnpm exec vitest run packages/core/test`

Expected: FAIL with unresolved imports.

- [ ] **Step 3: Implement minimal strict contracts and pure functions**

Define these exact exported types:

```ts
export type AccessMode = "read-only" | "workspace-write" | "full-access";
export type ReplyState = "processing" | "waiting-approval" | "completed" | "failed" | "interrupted";
export interface HookEnvelope {
  sessionId: string;
  turnId: string | null;
  event: "SessionStart" | "UserPromptSubmit" | "PostToolUse" | "Stop" | "SessionEnd";
  cwd: string;
  model: string | null;
  prompt: string | null;
  lastAssistantMessage: string | null;
  stopHookActive: boolean;
}
```

Implement paragraph/list/fenced-code tokenization in `split-markdown.ts`; if one fenced block alone exceeds the budget, split only its inner text and reopen/close the same fence in each chunk.

- [ ] **Step 4: Run core tests and type checking**

Run: `pnpm exec vitest run packages/core/test && pnpm --filter @codex-feishu/core typecheck`

Expected: PASS.

- [ ] **Step 5: Commit pure core contracts**

```bash
git add packages/core
git commit -m "feat: add sync contracts and content guards"
```

### Task 3: Add transactional SQLite state and safe-point queues

**Files:**
- Create: `packages/core/src/store/schema.ts`
- Create: `packages/core/src/store/store.ts`
- Create: `packages/core/src/queue.ts`
- Test: `packages/core/test/store.test.ts`
- Test: `packages/core/test/queue.test.ts`

**Interfaces:**
- Consumes: IDs and enums from `contracts.ts`.
- Produces: `SyncStore.open(path)`, `claimInboundMessage()`, `bindThreadChat()`, `recordOutboundIntent()`, `completeOutboundIntent()`, `enqueueInput()`, `claimNextInput()`, `saveProjectPolicy()`, and `appendAuditEvent()`.

- [ ] **Step 1: Write failing transaction and uniqueness tests**

```ts
const store = SyncStore.open(":memory:");
expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-1" })).toBe(true);
expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-1" })).toBe(false);
store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });
expect(() => store.bindThreadChat({ threadId: "thr-1", chatId: "oc-2", projectKey: "p-1" })).toThrow(/unique/i);
store.enqueueInput({ threadId: "thr-1", messageId: "m2", createdAt: 20, text: "second", attachments: [] });
store.enqueueInput({ threadId: "thr-1", messageId: "m1", createdAt: 10, text: "first", attachments: [] });
expect(store.claimNextInput("thr-1")?.messageId).toBe("m1");
```

- [ ] **Step 2: Run store tests and verify failure**

Run: `pnpm exec vitest run packages/core/test/store.test.ts packages/core/test/queue.test.ts`

Expected: FAIL because `SyncStore` is missing.

- [ ] **Step 3: Implement schema version 1 and atomic repositories**

Use `better-sqlite3` 13.0.3 with WAL for file-backed databases and foreign keys enabled. Create tables `threads`, `chats`, `messages`, `pending_inputs`, `reply_cards`, `project_policies`, `approval_rules`, `outbound_intents`, and `audit_events`. Add partial/ordinary unique constraints that enforce one active chat per thread and one active thread per chat.

Use the intent pattern:

```ts
const createOutboundIntent = db.transaction((input: OutboundIntentInput) => {
  const existing = findByIdempotency.get(input.idempotencyKey);
  if (existing) return existing;
  insertIntent.run({ ...input, state: "pending" });
  return findByIdempotency.get(input.idempotencyKey);
});
```

- [ ] **Step 4: Verify transactions and database reopen recovery**

Run: `pnpm exec vitest run packages/core/test/store.test.ts packages/core/test/queue.test.ts`

Expected: PASS, including a test that closes and reopens a temporary database without losing a pending intent.

- [ ] **Step 5: Commit state storage**

```bash
git add package.json pnpm-lock.yaml packages/core
git commit -m "feat: persist thread mappings and safe-point queues"
```

### Task 4: Implement hook parsing, IPC, and valid Stop continuation

**Files:**
- Create: `apps/hook-client/package.json`
- Create: `apps/hook-client/src/main.ts`
- Create: `apps/bridge/package.json`
- Create: `apps/bridge/src/ipc/protocol.ts`
- Create: `apps/bridge/src/ipc/server.ts`
- Create: `packages/codex/package.json`
- Create: `packages/codex/src/hook-event.ts`
- Test: `packages/codex/test/hook-event.test.ts`
- Test: `apps/bridge/test/ipc.test.ts`

**Interfaces:**
- Consumes: `HookEnvelope`, `SyncStore.claimNextInput()`.
- Produces: Unix-socket request `{ type: "hook", payload: HookEnvelope }` and response `{ continuationPrompt: string | null }`; Hook stdout is `{}` or a valid Stop continuation decision.

- [ ] **Step 1: Write failing hook normalization tests**

```ts
const event = normalizeHookInput({
  session_id: "thr-1",
  turn_id: "turn-1",
  cwd: "/repo",
  hook_event_name: "Stop",
  stop_hook_active: false,
  last_assistant_message: "done"
});
expect(event.sessionId).toBe("thr-1");
expect(renderHookResponse("next requirement")).toEqual({ decision: "block", reason: "next requirement" });
expect(renderHookResponse(null)).toEqual({});
```

- [ ] **Step 2: Run tests and verify missing implementation**

Run: `pnpm exec vitest run packages/codex/test/hook-event.test.ts apps/bridge/test/ipc.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement bounded, authenticated local IPC**

Create the Unix socket with mode `0600` inside a mode `0700` run directory. Reject payloads over 1 MiB, unknown message types, peer requests without the installation nonce, and JSON that fails Zod validation. Hook client behavior:

```ts
const fallback = input.hook_event_name === "Stop" ? {} : undefined;
try {
  const result = await sendHookWithin(1_500, normalizeHookInput(input));
  process.stdout.write(JSON.stringify(renderHookResponse(result.continuationPrompt)));
} catch {
  if (fallback) process.stdout.write(JSON.stringify(fallback));
  process.exitCode = 0;
}
```

The hook must never block the user turn because the daemon is offline.

- [ ] **Step 4: Run IPC tests including timeout and duplicate delivery**

Run: `pnpm exec vitest run packages/codex/test/hook-event.test.ts apps/bridge/test/ipc.test.ts`

Expected: PASS; timeout completes under 2 seconds and Stop emits valid JSON.

- [ ] **Step 5: Commit hook transport**

```bash
git add apps/hook-client apps/bridge packages/codex plugins/codex-feishu-sync/hooks
git commit -m "feat: connect Codex hooks to local bridge"
```

### Task 5: Build the Codex App Server client and compatibility gate

**Files:**
- Modify: `packages/codex/package.json`
- Create: `packages/codex/src/generated/`
- Create: `packages/codex/src/json-rpc-client.ts`
- Create: `packages/codex/src/app-server.ts`
- Create: `packages/codex/src/compatibility.ts`
- Create: `scripts/generate-codex-schema.sh`
- Create: `scripts/probe-codex-desktop.ts`
- Test: `packages/codex/test/json-rpc-client.test.ts`
- Test: `packages/codex/test/app-server.test.ts`
- Test: `packages/codex/test/compatibility.test.ts`

**Interfaces:**
- Consumes: installed `codex` executable and generated schemas.
- Produces: `CodexAppServer.start()`, `listThreads()`, `readThread()`, `resumeThread()`, `startTurn()`, `interruptTurn()`, `respondToApproval()`, `onNotification()`, and `probeCompatibility()`.

- [ ] **Step 1: Generate exact current schemas and write failing protocol tests**

Run: `codex app-server generate-ts --out packages/codex/src/generated`

Test initialization ordering and correlated responses:

```ts
const fake = new FakeJsonlProcess();
const client = new JsonRpcClient(fake);
const pending = client.request("thread/read", { threadId: "thr-1", includeTurns: false });
fake.emitLine({ id: 1, result: { thread: { id: "thr-1" } } });
await expect(pending).resolves.toMatchObject({ thread: { id: "thr-1" } });
```

- [ ] **Step 2: Verify tests fail before the client exists**

Run: `pnpm exec vitest run packages/codex/test`

Expected: FAIL.

- [ ] **Step 3: Implement stdio lifecycle and stable facade**

Spawn `codex app-server` with `stdio: ["pipe", "pipe", "pipe"]`; send `initialize`, wait for its result, then send `initialized`. Never enable `experimentalApi` in the default client. Maintain request IDs, reject all pending requests on process exit, cap each JSONL line at 8 MiB, and map these stable notifications: `item/agentMessage/delta`, `turn/completed`, `thread/archived`, `thread/unarchived`, `thread/name/updated`, approval requests, and `serverRequest/resolved`.

Define compatibility result:

```ts
export interface CompatibilityReport {
  mode: "full" | "outbound-only";
  codexVersion: string;
  canListDesktopThreads: boolean;
  canReadDesktopThread: boolean;
  missingMethods: string[];
}
```

- [ ] **Step 4: Run automated protocol tests and the read-only desktop probe**

Run:

```bash
pnpm exec vitest run packages/codex/test
pnpm exec tsx scripts/probe-codex-desktop.ts --read-only
```

Expected: tests PASS; probe lists at least one `source: "vscode"` desktop thread, reads its name/cwd, and performs no `turn/start` call. If list/read fail, report `outbound-only` and stop before Phase 2.

- [ ] **Step 5: Commit Codex adapter and generated schema**

```bash
git add packages/codex scripts/generate-codex-schema.sh scripts/probe-codex-desktop.ts
git commit -m "feat: add stable Codex App Server adapter"
```

---

## Phase 2 — Feishu Transport and Presentation

### Task 6: Connect the Feishu Channel SDK with owner-only mention policy

**Files:**
- Create: `packages/feishu/package.json`
- Create: `packages/feishu/src/channel.ts`
- Create: `packages/feishu/src/policy.ts`
- Test: `packages/feishu/test/policy.test.ts`
- Test: `packages/feishu/test/channel.test.ts`

**Interfaces:**
- Consumes: `InboundFeishuMessage`, `SyncStore` mapping lookup.
- Produces: `FeishuChannelAdapter.connect()`, normalized `message`, `cardAction`, `botLeave`, and connection-status events.

- [ ] **Step 1: Write failing admission tests**

```ts
expect(admitMessage(ownerMention, context)).toEqual({ accepted: true });
expect(admitMessage({ ...ownerMention, mentionedBot: false }, context)).toEqual({ accepted: false, reason: "missing_mention" });
expect(admitMessage({ ...ownerMention, senderId: "ou_other" }, context)).toEqual({ accepted: false, reason: "not_owner" });
expect(admitMessage({ ...ownerMention, chatId: "oc_unknown" }, context)).toEqual({ accepted: false, reason: "unmapped_chat" });
```

- [ ] **Step 2: Run tests and verify failure**

Run: `pnpm exec vitest run packages/feishu/test/policy.test.ts packages/feishu/test/channel.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement Channel SDK configuration**

Pin `@larksuiteoapi/node-sdk` to `1.73.0`. Configure group allowlisting from active `chatId` mappings, `requireMention: true`, owner allowlist, self-message rejection, 12-hour dedup, per-chat serialization, and stale-message rejection. Subscribe only to `message`, `cardAction`, `botLeave`, `reconnecting`, `reconnected`, and `error`.

Do not request or process all group messages. Normalize text, image, and file resources; mark audio/video/sticker as unsupported before dispatch.

- [ ] **Step 4: Run adapter tests with recorded redacted payloads**

Run: `pnpm exec vitest run packages/feishu/test`

Expected: PASS; duplicate event IDs and non-owner mentions never reach the business handler.

- [ ] **Step 5: Commit Feishu ingress**

```bash
git add package.json pnpm-lock.yaml packages/feishu
git commit -m "feat: add owner-only Feishu channel ingress"
```

### Task 7: Implement idempotent group creation and silent name reconciliation

**Files:**
- Create: `packages/feishu/src/groups.ts`
- Test: `packages/feishu/test/groups.test.ts`

**Interfaces:**
- Consumes: `expectedChatName()`, `SyncStore` outbound intents.
- Produces: `ensureChatForFirstReply()`, `reconcileChatName()`, and `freezeChatMapping()`.

- [ ] **Step 1: Write failing group lifecycle tests**

```ts
const first = await groups.ensureChatForFirstReply(thread);
const retry = await groups.ensureChatForFirstReply(thread);
expect(first.chatId).toBe(retry.chatId);
expect(fakeApi.createChat).toHaveBeenCalledTimes(1);
await groups.reconcileChatName({ ...thread, archived: true });
expect(fakeApi.updateChat).toHaveBeenLastCalledWith(expect.objectContaining({ name: "[已归档] harness | 修复蓝牙" }));
expect(fakeApi.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("归档") }));
```

- [ ] **Step 2: Run focused tests and verify failure**

Run: `pnpm exec vitest run packages/feishu/test/groups.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement create/update intent state machine**

Use Feishu create-group UUID derived from `sha256("chat:" + threadId).slice(0, 50)`. Persist pending intent before API call; on ambiguous timeout, search only groups visible to the bot whose exact expected name and local creation window match, otherwise mark `needs_confirmation` instead of creating again. Invite only owner; the calling bot joins automatically.

Debounce name changes for 5 seconds. On bot-leave, set mapping `frozen` and stop retries. On chat-not-found, mark mapping inactive so the next final reply may create a replacement.

- [ ] **Step 4: Run retry, archive, deletion, and bot-leave tests**

Run: `pnpm exec vitest run packages/feishu/test/groups.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit group lifecycle**

```bash
git add packages/feishu/src/groups.ts packages/feishu/test/groups.test.ts
git commit -m "feat: map Codex threads to Feishu groups"
```

### Task 8: Build reply cards, streaming updates, semantic splitting, and post fallback

**Files:**
- Create: `packages/feishu/src/cards/reply-card.ts`
- Create: `packages/feishu/src/cards/stream-controller.ts`
- Test: `packages/feishu/test/reply-card.test.ts`
- Test: `packages/feishu/test/stream-controller.test.ts`

**Interfaces:**
- Consumes: `ReplyState`, `splitMarkdownByBudget()`, redacted content.
- Produces: `renderReplyCard()`, `ReplyStream.start()`, `append()`, `setStatus()`, `finish()`, and `fail()`.

- [ ] **Step 1: Write failing snapshot and ordering tests**

```ts
expect(renderReplyCard({ state: "processing", body: "", footer: footer }).header.template).toBe("blue");
expect(renderReplyCard({ state: "completed", body: "Done", footer: footer }).header.template).toBe("green");
await stream.append("A");
await stream.append("B");
await clock.advanceAsync(500);
expect(fakeApi.sequences()).toEqual([1]);
expect(fakeApi.lastBody()).toContain("AB");
await stream.finish();
expect(fakeApi.streamingMode()).toBe(false);
```

- [ ] **Step 2: Run tests and verify failure**

Run: `pnpm exec vitest run packages/feishu/test/reply-card.test.ts packages/feishu/test/stream-controller.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement Card JSON 2.0 rendering and update coalescing**

Use a single markdown element for final body plus structured footer fields. Theme mapping is blue/orange/green/red. Coalesce deltas to at most 2 updates/second and maintain strictly increasing sequence values. At completion, set `streaming_mode: false` and summary to the first non-empty sentence, capped at 120 Unicode scalars.

Before every send, serialize the actual transport envelope. If it approaches 30 KB, split with `splitMarkdownByBudget()` and title cards `Codex 回复 i/N`. On a CardKit schema, permission, or unsupported-client error, send `post` markdown chunks referencing the same source message.

- [ ] **Step 4: Run snapshots, 30 KB boundary, failure, and out-of-order tests**

Run: `pnpm exec vitest run packages/feishu/test/reply-card.test.ts packages/feishu/test/stream-controller.test.ts`

Expected: PASS; no request exceeds 30 KB and an older async completion cannot overwrite a newer card version.

- [ ] **Step 5: Commit presentation layer**

```bash
git add packages/feishu/src/cards packages/feishu/test
git commit -m "feat: stream Codex replies into Feishu cards"
```

---

## Phase 3 — End-to-End Orchestration, Permissions, and Media

### Task 9: Orchestrate desktop prompts and first-reply group creation

**Files:**
- Create: `apps/bridge/src/orchestrator.ts`
- Create: `apps/bridge/src/main.ts`
- Create: `apps/bridge/src/runtime-paths.ts`
- Test: `apps/bridge/test/desktop-outbound.test.ts`

**Interfaces:**
- Consumes: Hook IPC, `SyncStore`, Codex thread reader, Feishu groups/cards.
- Produces: desktop-origin outbound flow and periodic thread reconciliation.

- [ ] **Step 1: Write a failing first-reply integration test**

```ts
await orchestrator.onHook(promptHook("thr-1", "Fix Bluetooth"));
expect(fakeFeishu.createChat).not.toHaveBeenCalled();
await orchestrator.onHook(stopHook("thr-1", "Fixed and tested"));
expect(fakeFeishu.createChat).toHaveBeenCalledTimes(1);
expect(fakeFeishu.sentKinds()).toEqual(["desktop-request", "reply-card"]);
await orchestrator.onHook(stopHook("thr-1", "Fixed and tested"));
expect(fakeFeishu.createChat).toHaveBeenCalledTimes(1);
expect(fakeFeishu.replyCount()).toBe(1);
```

- [ ] **Step 2: Run integration test and verify failure**

Run: `pnpm exec vitest run apps/bridge/test/desktop-outbound.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement desktop lifecycle state transitions**

`UserPromptSubmit` records the redacted visible prompt keyed by `turnId`; if a chat exists, send the request immediately. `PostToolUse` updates only a generic stage label derived from tool name, never tool output. `Stop` reads thread metadata via App Server, creates the chat if needed, sends any deferred request, completes the same reply card with `last_assistant_message`, and claims one safe-point queued input when `stop_hook_active` is false. `SessionEnd` triggers reconciliation only; it does not infer archive from reason `other`.

Run active and archived `thread/list` reconciliation at startup and every 60 seconds for mapped threads; update names silently.

- [ ] **Step 4: Verify duplicate hooks, missing prompts, archive, and outbound-only mode**

Run: `pnpm exec vitest run apps/bridge/test/desktop-outbound.test.ts`

Expected: PASS; when App Server compatibility is outbound-only, Stop still pushes to an already mapped chat and records a clear local warning.

- [ ] **Step 5: Commit desktop outbound orchestration**

```bash
git add apps/bridge
git commit -m "feat: mirror desktop Codex turns to Feishu"
```

### Task 10: Route Feishu input into the mapped Codex thread and support safe stopping

**Files:**
- Create: `apps/bridge/src/inbound-runner.ts`
- Test: `apps/bridge/test/feishu-inbound.test.ts`
- Test: `apps/bridge/test/crash-recovery.test.ts`

**Interfaces:**
- Consumes: admitted Feishu message, mapping, project policy, App Server facade, reply stream.
- Produces: idle `turn/start`, active safe-point queue, `turn/interrupt`, and `needs_confirmation` recovery state.

- [ ] **Step 1: Write failing idle, queue, and interrupt tests**

```ts
await runner.onMessage(message("oc-1", "@bot run tests"));
expect(fakeCodex.calls()).toEqual(["thread/resume", "turn/start"]);
fakeCodex.setThreadStatus("thr-1", "active");
await runner.onMessage(message("oc-1", "@bot also lint"));
expect(store.pendingCount("thr-1")).toBe(1);
expect(fakeCodex.calls()).not.toContain("turn/steer");
await runner.stop("thr-1");
expect(fakeCodex.lastCall()).toBe("turn/interrupt");
```

- [ ] **Step 2: Run tests and verify failure**

Run: `pnpm exec vitest run apps/bridge/test/feishu-inbound.test.ts apps/bridge/test/crash-recovery.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement exact-thread routing and origin deduplication**

For idle threads: persist a `starting` turn intent, call `thread/resume`, create the reply stream referencing the Feishu message, then call `turn/start` with `clientUserMessageId = "feishu:" + messageId`, the saved `cwd`, and policy-derived sandbox/approval settings. Register returned `turnId` as origin `feishu` so Hooks cannot duplicate output.

For active desktop threads: enqueue only; never call `turn/steer`. For active bridge-owned threads: enqueue unless the user explicitly presses the stop button. On process restart, a `starting` or `running` intent without a confirmed terminal event becomes `needs_confirmation`; do not reissue `turn/start`.

- [ ] **Step 4: Verify stream completion, interruption, ordering, and ambiguous recovery**

Run: `pnpm exec vitest run apps/bridge/test/feishu-inbound.test.ts apps/bridge/test/crash-recovery.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit inbound routing**

```bash
git add apps/bridge/src/inbound-runner.ts apps/bridge/test
git commit -m "feat: continue mapped Codex threads from Feishu"
```

### Task 11: Add project permission modes and approval cards

**Files:**
- Create: `packages/feishu/src/cards/approval-card.ts`
- Create: `apps/bridge/src/approvals.ts`
- Test: `apps/bridge/test/approvals.test.ts`
- Test: `packages/feishu/test/approval-card.test.ts`

**Interfaces:**
- Consumes: App Server approval requests and `availableDecisions`.
- Produces: project-mode card, one-time/session/policy decisions, exact fingerprint rules, and audit events.

- [ ] **Step 1: Write failing permission-scope tests**

```ts
expect(toTurnPolicy("read-only")).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
expect(toTurnPolicy("workspace-write")).toMatchObject({ sandboxPolicy: { type: "workspaceWrite" } });
expect(requireSecondConfirmation("workspace-write", "full-access")).toBe(true);
expect(requireSecondConfirmation("full-access", "workspace-write")).toBe(false);
expect(decisionButtons({ availableDecisions: ["accept", "decline"] })).toEqual(["allow-once", "deny"]);
```

- [ ] **Step 2: Run tests and verify failure**

Run: `pnpm exec vitest run apps/bridge/test/approvals.test.ts packages/feishu/test/approval-card.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement capability-aware approvals**

Render only decisions supported by the request. Map “允许一次” to `accept`, “始终允许” to `acceptWithExecpolicyAmendment` when `proposedExecpolicyAmendment` exists, otherwise to `acceptForSession` and label it “本会话允许”; never claim persistence the protocol did not grant. File approvals support only `accept`, `acceptForSession`, `decline`, and `cancel`.

For built-in permission requests, grant only the requested subset and use `scope: "session"` for session persistence. Save an exact normalized operation fingerprint only when a safe protocol rule is unavailable. Every button callback verifies owner, chat, thread, turn, request ID, nonce, expiry, and unresolved state.

Full-access mode card creates a pending challenge valid for 60 seconds; the second action must carry the same challenge ID before saving policy.

- [ ] **Step 4: Run replay, other-user, expiry, and narrowing tests**

Run: `pnpm exec vitest run apps/bridge/test/approvals.test.ts packages/feishu/test/approval-card.test.ts`

Expected: PASS; replayed callbacks and permissions not present in the original request are rejected.

- [ ] **Step 5: Commit permissions**

```bash
git add apps/bridge/src/approvals.ts apps/bridge/test packages/feishu/src/cards/approval-card.ts packages/feishu/test/approval-card.test.ts
git commit -m "feat: manage Codex approvals from Feishu"
```

### Task 12: Download bounded image/file inputs and clean temporary data

**Files:**
- Create: `packages/feishu/src/media.ts`
- Test: `packages/feishu/test/media.test.ts`
- Test: `apps/bridge/test/media-inbound.test.ts`

**Interfaces:**
- Consumes: Channel SDK resources.
- Produces: `downloadAttachments(message, limits) -> LocalAttachment[]` and `cleanupAttachments(turnId)`.

- [ ] **Step 1: Write failing attachment-limit tests**

```ts
await expect(downloadAttachments(messageWithFiles(6), limits)).rejects.toMatchObject({ code: "too_many_attachments" });
await expect(downloadAttachments(messageWithSize(20 * MiB + 1), limits)).rejects.toMatchObject({ code: "attachment_too_large" });
const files = await downloadAttachments(messageWithImageAndCode(), limits);
expect(files).toHaveLength(2);
expect(files.every((file) => file.path.startsWith(tempRoot))).toBe(true);
```

- [ ] **Step 2: Run tests and verify failure**

Run: `pnpm exec vitest run packages/feishu/test/media.test.ts apps/bridge/test/media-inbound.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement preflight, streaming download, and cleanup**

Reject unsupported media and declared limit violations before `thread/resume`. Download into a per-turn mode `0700` directory using random basenames and sanitized extensions; open files with exclusive create, enforce 20 MiB while streaming even if declared size is absent, and reject symlinks. Map image inputs to App Server local-image input items and other files to a text instruction containing only the controlled local path.

Delete per-turn directories after terminal status; a startup janitor removes abandoned directories older than 24 hours.

- [ ] **Step 4: Verify traversal, missing size, partial download, and cleanup cases**

Run: `pnpm exec vitest run packages/feishu/test/media.test.ts apps/bridge/test/media-inbound.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit media support**

```bash
git add packages/feishu/src/media.ts packages/feishu/test/media.test.ts apps/bridge/test/media-inbound.test.ts
git commit -m "feat: accept bounded Feishu attachments"
```

---

## Phase 4 — Keychain, macOS Runtime, Installation, and Acceptance

### Task 13: Store credentials in Keychain and implement setup/replace-bot flows

**Files:**
- Create: `apps/macos/Package.swift`
- Create: `apps/macos/Sources/KeychainCLI/main.swift`
- Create: `apps/bridge/src/credentials.ts`
- Create: `apps/control-cli/package.json`
- Create: `apps/control-cli/src/main.ts`
- Test: `apps/macos/Tests/KeychainCLITests/KeychainCLITests.swift`
- Test: `apps/control-cli/test/setup.test.ts`

**Interfaces:**
- Consumes: Feishu credentials supplied interactively.
- Produces: Keychain services `com.codex-feishu-sync.app-id`, `app-secret`, `owner-open-id`, `install-nonce`; control commands `setup`, `replace-bot`, `status`, `pause`, `resume`, `project`, and `doctor`.

- [ ] **Step 1: Write failing Keychain and setup-state tests**

```swift
func testSecretRoundTripAndDelete() throws {
    try store.set(service: "test.service", account: "default", secret: Data("secret".utf8))
    XCTAssertEqual(try store.get(service: "test.service", account: "default"), Data("secret".utf8))
    try store.delete(service: "test.service", account: "default")
    XCTAssertNil(try store.get(service: "test.service", account: "default"))
}
```

```ts
await setup.stageCredentials({ appId: "cli_new", appSecret: "secret" });
expect(keychain.writes()).toEqual(["staged-app-id", "staged-app-secret"]);
expect(configFile).not.toContain("secret");
```

- [ ] **Step 2: Run Swift and TypeScript tests and verify failure**

Run: `swift test --package-path apps/macos && pnpm exec vitest run apps/control-cli/test/setup.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement stdin-based Keychain helper and two-phase robot replacement**

`codex-feishu-keychain set <service> <account>` reads the secret bytes from stdin; secrets never appear in arguments. `get` writes only the secret to stdout and errors use stderr without echoing values. Use `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`.

Setup validates App ID/secret by connecting the Channel SDK, resolves bot identity, and confirms the owner Open ID before promoting staged keys. Robot replacement pauses ingress, validates staged credentials, attempts adding the new bot to each mapped chat, marks unmovable chats `awaiting_manual_bot`, asks for confirmation, promotes keys, deletes old keys, reconnects, and resumes.

- [ ] **Step 4: Verify credentials do not reach files, args, or logs**

Run:

```bash
swift test --package-path apps/macos
pnpm exec vitest run apps/control-cli/test/setup.test.ts
rg -n "appSecret|secret-value" "$HOME/Library/Application Support/Codex Feishu Sync" --glob '!*.sock'
```

Expected: tests PASS and `rg` finds no credential value.

- [ ] **Step 5: Commit credentials and control CLI**

```bash
git add apps/macos apps/control-cli apps/bridge/src/credentials.ts package.json pnpm-lock.yaml
git commit -m "feat: secure Feishu credentials in macOS Keychain"
```

### Task 14: Add launchd installation and the menu-bar status app

**Files:**
- Create: `apps/installer/package.json`
- Create: `apps/installer/src/main.ts`
- Create: `apps/macos/Sources/MenuBarApp/main.swift`
- Create: `apps/macos/Sources/MenuBarApp/ControlClient.swift`
- Create: `apps/installer/test/launch-agent.test.ts`
- Create: `apps/macos/Tests/MenuBarAppTests/ControlClientTests.swift`
- Modify: `plugins/codex-feishu-sync/scripts/install.sh`

**Interfaces:**
- Consumes: built daemon, hook client, control CLI, Keychain helper, menu app, repo marketplace.
- Produces: `~/Library/Application Support/Codex Feishu Sync`, `com.codex-feishu-sync.bridge.plist`, `com.codex-feishu-sync.menu.plist`, executable wrappers, and uninstall manifest.

- [ ] **Step 1: Write failing plist and status parsing tests**

```ts
const plist = renderLaunchAgent({ nodePath: "/absolute/node", bridgePath: "/app/bridge.js" });
expect(plist).toContain("<string>/absolute/node</string>");
expect(plist).not.toContain("App Secret");
expect(plist).toContain("RunAtLoad");
expect(plist).toContain("KeepAlive");
```

- [ ] **Step 2: Run tests and verify failure**

Run: `pnpm exec vitest run apps/installer/test && swift test --package-path apps/macos`

Expected: FAIL.

- [ ] **Step 3: Implement atomic installation and menu actions**

Installer builds TypeScript bundles and Swift release products into a staging directory, validates the plugin, then atomically swaps versioned runtime directories. Wrapper scripts use the absolute Node executable detected from `process.execPath`. Plists contain only executable paths and non-secret runtime paths. Use `launchctl bootstrap gui/$(id -u)` and `kickstart`; uninstall uses `bootout`, removes only paths listed in the install manifest, and leaves the source Git repository intact.

Menu app polls `codex-feishu-ctl status --json` every 2 seconds and renders exactly: 已连接, 同步已暂停, 飞书断线, or Codex 不可用. Actions call control CLI for pause/resume, project settings, permission settings, replace bot, redacted logs, and quit. It never receives App Secret.

- [ ] **Step 4: Run dry-run install tests and build release binaries**

Run:

```bash
pnpm exec vitest run apps/installer/test
swift test --package-path apps/macos
pnpm --filter @codex-feishu/installer start -- --dry-run --output /tmp/codex-feishu-install-plan.json
swift build -c release --package-path apps/macos
```

Expected: PASS; dry-run contains only paths/actions and no secrets.

- [ ] **Step 5: Commit macOS runtime**

```bash
git add apps/installer apps/macos plugins/codex-feishu-sync/scripts/install.sh package.json pnpm-lock.yaml
git commit -m "feat: install the bridge as a macOS background service"
```

### Task 15: Add diagnostics, recovery, full verification, and local plugin installation

**Files:**
- Create: `apps/bridge/src/diagnostics.ts`
- Create: `apps/bridge/test/reliability.test.ts`
- Create: `tests/e2e/fake-feishu.test.ts`
- Create: `tests/e2e/fake-app-server.test.ts`
- Create: `docs/setup-feishu.md`
- Create: `docs/operations.md`
- Modify: `plugins/codex-feishu-sync/skills/codex-feishu-sync/SKILL.md`

**Interfaces:**
- Consumes: all completed packages.
- Produces: redacted doctor report, recovery verification, user setup guide, installed repo-local plugin, and manual acceptance checklist.

- [ ] **Step 1: Write failing reliability and redaction tests**

```ts
await fakeFeishu.failNext("patch", { code: "rate_limited" });
await stream.append("result");
await retryClock.runAllAsync();
expect(fakeFeishu.patchAttempts()).toBe(2);
expect(doctor({ appSecret: "secret", cwd: "/Users/alice/repo" })).not.toMatch(/secret|\/Users\/alice/);
expect(recover({ state: "running", terminalEvent: null })).toBe("needs_confirmation");
```

- [ ] **Step 2: Run all automated tests and verify the new tests fail**

Run: `pnpm test && swift test --package-path apps/macos`

Expected: FAIL only in the new reliability/doctor coverage.

- [ ] **Step 3: Implement bounded retry, backups, doctor, and operating docs**

Use exponential backoff with jitter and a maximum of 5 send attempts. Keep SQLite WAL checkpoints and seven daily rolling backups. Doctor output contains versions, boolean capability results, connection state, queue counts, and hashed project/chat/thread identifiers; it excludes prompts, replies, file contents, credentials, token values, and absolute paths.

`docs/setup-feishu.md` must list the exact Feishu app capabilities/scopes, long-connection event subscriptions, card callback subscription, installation commands, owner binding, and replacement workflow. `docs/operations.md` must cover pause/resume, project switches, permissions, offline limitations, backup recovery, uninstall, and LOCAL-ONLY Git status.

- [ ] **Step 4: Run complete automated verification**

Run:

```bash
pnpm typecheck
pnpm test
pnpm build
swift test --package-path apps/macos
swift build -c release --package-path apps/macos
pnpm validate:plugin
git diff --check
```

Expected: all commands PASS.

- [ ] **Step 5: Install the repo-local marketplace and plugin, then run setup**

Run:

```bash
codex plugin marketplace add "$PWD"
codex plugin add codex-feishu-sync@personal
pnpm --filter @codex-feishu/installer start -- install
"$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl" setup
```

If the repo marketplace name generated by plugin-creator is not `personal`, read `.agents/plugins/marketplace.json` and substitute its exact `name` in the `codex plugin add` command. Do not edit the marketplace by hand.

- [ ] **Step 6: Perform the real Feishu/Codex acceptance checklist**

Use a disposable local test project and a disposable Codex desktop thread:

1. Send a desktop request; verify no group exists before the first reply and exactly one group exists afterward.
2. Verify group name is `project | thread`, request is a compact post, and reply is one card.
3. From Feishu, send plain text without @; verify no Codex turn starts.
4. Send owner `@bot` text; verify `thread/read` shows the new turn in the same thread ID.
5. While a desktop turn runs, send another `@bot`; verify it waits for Stop safe point.
6. Test image and code-file inputs plus 6-file and 20 MiB limit rejection.
7. Test allow once, session/policy allow when offered, deny, and full-access second confirmation.
8. Archive/unarchive the Codex thread; verify only the group name changes and no archive card appears.
9. Pause the project and global sync; verify no new groups or turns start.
10. Disconnect the Mac; verify Feishu input is not falsely acknowledged as queued.
11. Inspect doctor/logs/database/plists/process list; verify no secret, full prompt/reply, diff, terminal output, or absolute path leakage.

- [ ] **Step 7: Commit verified documentation and installation state**

```bash
git add apps/bridge docs plugins/codex-feishu-sync/skills tests
git commit -m "test: verify Codex Feishu sync end to end"
git status --short
git log --oneline --decorate -10
```

Expected: clean working tree and all commits remain local with no configured push performed.

---

## Plan Self-Review Record

- Spec coverage: group lifecycle, one-to-one mapping, desktop outbound, Feishu inbound, safe-point queue, stop, cards, fallback, permissions, attachments, Keychain, menu bar, replacement, privacy, retries, backups, diagnostics, installation, and end-to-end acceptance are each assigned to an explicit task.
- Placeholder scan: prohibited placeholder markers are absent; every task includes exact files, interfaces, tests, commands, expected outcomes, and a commit.
- Type consistency: shared IDs and enums originate in `packages/core/src/contracts.ts`; adapters consume those types. `SyncStore`, `CodexAppServer`, `FeishuChannelAdapter`, and `Orchestrator` method names are stable throughout the plan.
- Compatibility gate: Phase 2 must not begin if the read-only Codex desktop probe cannot list/read desktop threads. The permitted fallback is outbound-only; creating a new thread to impersonate the original is forbidden.
