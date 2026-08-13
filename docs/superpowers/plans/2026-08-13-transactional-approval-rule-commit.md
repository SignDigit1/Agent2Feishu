# Transactional Exact Approval Rule Commit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve `始终允许（仅此操作）` while making permanent rule creation atomically ordered against shutdown, request resolution, expiry, mapping changes, and recovery.

**Architecture:** Add a dedicated durable approval-rule commit record rather than stretching the generic outbound-intent state enum. The response write is claimed and recorded first; a final SQLite `BEGIN IMMEDIATE` transaction is the only code path allowed to insert an exact rule. `ApprovalManager` prepares bounded filesystem snapshots, uses the new Store transitions, and makes protocol-native amendments independent of local `realpath`.

**Tech Stack:** TypeScript, Node.js streams and `fs.promises.realpath`, SQLite through `better-sqlite3`, Vitest, pnpm workspaces.

## Global Constraints

- `始终允许` is project-scoped and exact-operation-scoped; it is never a command prefix, directory wildcard, or global grant.
- Protocol-provided `proposedExecpolicyAmendment` takes precedence over the plugin-local exact rule.
- Cards, audit rows, intents, and rules must not persist or send raw commands, cwd/project paths, prompts, terminal output, secrets, or App Server generation IDs.
- A successful approval response must never be sent twice, even when later Store or audit bookkeeping fails.
- A terminal event must never be followed by creation of new local authority.
- Unknown, inaccessible, non-host, or non-canonical cwd disables only the local exact rule; it must not block a protocol-native amendment.
- All source changes and commits remain local; do not push or create a remote repository.

---

### Task 1: Add the durable exact-rule commit transaction

**Files:**
- Modify: `packages/core/src/store/schema.ts`
- Modify: `packages/core/src/store/store.ts`
- Test: `packages/core/test/store.test.ts`

**Interfaces:**
- Consumes: existing opaque `approval-request:*`, `approval-generation:*`, active `threads`/`chats` mappings, `outbound_intents`, and `approval_rules`.
- Produces: `claimExactApprovalResponse()`, `markExactApprovalResponseWritten()`, `commitExactRuleFromApproval()`, `revokeExactApprovalCommit()`, and `revokeExactApprovalGeneration()`.

- [ ] **Step 1: Write failing schema migration and privacy tests**

Add a migration test asserting schema version `14` and a dedicated table whose durable columns contain only opaque or hashed authority data:

```ts
expect(schemaVersion(db)).toBe(14);
expect(tableColumns(db, "approval_rule_commits")).toEqual(expect.arrayContaining([
  "request_ref",
  "approval_generation_ref",
  "owner_token",
  "project_ref",
  "thread_id",
  "chat_id",
  "operation_fingerprint",
  "mapping_cwd_fingerprint",
  "protocol_method",
  "decision_family",
  "expires_at",
  "state",
]));
expect(tableColumns(db, "approval_rule_commits")).not.toEqual(
  expect.arrayContaining(["cwd", "command", "project_key", "generation"]),
);
```

Use this state constraint:

```sql
CHECK (state IN (
  'responding',
  'response_written',
  'committed',
  'revoked',
  'needs_confirmation',
  'completed_without_rule'
))
```

- [ ] **Step 2: Run the schema test and verify RED**

Run:

```bash
pnpm exec vitest run packages/core/test/store.test.ts -t "migrates exact approval rule commits to schema v14"
```

Expected: FAIL because schema version remains `13` and `approval_rule_commits` does not exist.

- [ ] **Step 3: Add schema v14**

Create `SCHEMA_V14` with:

```sql
CREATE TABLE approval_rule_commits (
  request_ref TEXT PRIMARY KEY REFERENCES outbound_intents(idempotency_key) ON DELETE CASCADE,
  approval_generation_ref TEXT NOT NULL COLLATE BINARY,
  owner_token TEXT NOT NULL,
  project_ref TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  operation_fingerprint TEXT NOT NULL,
  mapping_cwd_fingerprint TEXT NOT NULL,
  protocol_method TEXT NOT NULL,
  decision_family TEXT NOT NULL CHECK (decision_family = 'once'),
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'responding', 'response_written', 'committed', 'revoked',
    'needs_confirmation', 'completed_without_rule'
  )),
  terminal_reason TEXT,
  created_at INTEGER NOT NULL,
  response_written_at INTEGER,
  completed_at INTEGER
);

CREATE INDEX approval_rule_commits_generation_state
ON approval_rule_commits(approval_generation_ref, state);
```

Increment `SCHEMA_VERSION` to `14`. Existing pending approval intents remain fail-closed and do not receive a synthetic commit record.

- [ ] **Step 4: Write failing claim, response-written, revoke, and commit tests**

Define Store inputs in `store.ts`:

```ts
export interface ExactApprovalResponseClaimInput {
  requestRef: string;
  approvalGenerationRef: string;
  ownerToken: string;
  projectKey: string;       // compared in the transaction, never persisted here
  projectRef: string;
  threadId: string;
  chatId: string;
  expectedMappingCwd: string;
  mappingCwdFingerprint: string;
  operationFingerprint: string;
  protocolMethod: string;
  expiresAt: number;
  now: number;
}

export interface ExactApprovalRuleCommitInput {
  requestRef: string;
  approvalGenerationRef: string;
  ownerToken: string;
  projectKey: string;
  projectRef: string;
  threadId: string;
  chatId: string;
  expectedMappingCwd: string;
  mappingCwdFingerprint: string;
  finalOperationFingerprint: string;
  protocolMethod: string;
  now: number;
}

export type ExactApprovalRuleCommitResult =
  | { committed: true }
  | { committed: false; reason: "revoked" | "expired" | "mapping_changed" | "snapshot_changed" | "lost_owner" | "wrong_state" };
```

Add tests proving:

```ts
const claimed = store.claimExactApprovalResponse(claim);
expect(claimed.claimed).toBe(true);
expect(store.claimExactApprovalResponse({ ...claim, ownerToken: "peer" }).claimed).toBe(false);

expect(store.markExactApprovalResponseWritten(ref, generation, owner, 20)).toBe(true);
expect(store.commitExactRuleFromApproval(finalize).committed).toBe(true);
expect(store.findApprovalRule(projectRef, fingerprint, method, "once")).not.toBeNull();
expect(store.findApprovalIntent(ref, generation)?.state).toBe("completed");
```

Also cover revoke-first, expiry, changed chat/thread mapping, changed persisted cwd, changed final fingerprint, wrong owner, and wrong generation. Each failed commit must leave `approval_rules` unchanged.

- [ ] **Step 5: Run the transaction tests and verify RED**

Run:

```bash
pnpm exec vitest run packages/core/test/store.test.ts -t "exact approval"
```

Expected: FAIL because the five Store methods and v14 commit state do not exist.

- [ ] **Step 6: Implement exact Store transitions**

Implement all five methods with `transaction.immediate()`:

```ts
claimExactApprovalResponse(input: ExactApprovalResponseClaimInput): { claimed: boolean }
markExactApprovalResponseWritten(
  requestRef: string,
  approvalGenerationRef: string,
  ownerToken: string,
  writtenAt?: number,
): boolean
commitExactRuleFromApproval(input: ExactApprovalRuleCommitInput): ExactApprovalRuleCommitResult
revokeExactApprovalCommit(
  requestRef: string,
  approvalGenerationRef: string,
  reason: string,
  now?: number,
): boolean
revokeExactApprovalGeneration(
  approvalGenerationRef: string,
  reason: string,
  now?: number,
): number
```

`claimExactApprovalResponse()` must check the exact pending approval intent, active thread/chat/project/cwd mapping, and `expiresAt > now` before inserting `responding`.

`commitExactRuleFromApproval()` must perform, in one `BEGIN IMMEDIATE` transaction:

1. exact request/generation/owner/state lookup;
2. TTL and active mapping recheck;
3. mapping cwd equality and hashed snapshot equality;
4. final operation fingerprint equality;
5. `approval_rules` idempotent insert;
6. commit-row `committed` transition;
7. outbound-intent `completed` transition.

No caller may insert the rule before this method returns `{ committed: true }`.

- [ ] **Step 7: Write and run two-connection race tests**

Use two `SyncStore` instances on one database file:

```ts
const responseWritten = storeA.markExactApprovalResponseWritten(ref, generation, owner, 30);
expect(responseWritten).toBe(true);

const [revoke, commit] = await raceAtBarrier(
  () => storeB.revokeExactApprovalCommit(ref, generation, "close", 31),
  () => storeA.commitExactRuleFromApproval({ ...finalize, now: 31 }),
);

expect(Number(revoke) + Number(commit.committed)).toBe(1);
expect(storeA.findApprovalRule(projectRef, fingerprint, method, "once") !== null)
  .toBe(commit.committed);
```

Run:

```bash
pnpm exec vitest run packages/core/test/store.test.ts
```

Expected: PASS, including migration, privacy, CAS, and race coverage.

- [ ] **Step 8: Commit Task 1**

```bash
git add packages/core/src/store/schema.ts packages/core/src/store/store.ts packages/core/test/store.test.ts
git commit -m "feat: add transactional approval rule commits"
```

---

### Task 2: Route ApprovalManager through the transactional commit fence

**Files:**
- Modify: `apps/bridge/src/approvals.ts`
- Modify: `apps/bridge/src/main.ts`
- Test: `apps/bridge/test/approvals.test.ts`
- Test: `apps/bridge/test/main.test.ts`

**Interfaces:**
- Consumes: Task 1 Store methods, `respondToApprovalAsync()`, `resolveTrustedCanonicalCwd()`, active mapping lookup, and protocol approval capability metadata.
- Produces: one terminal exact-rule response flow, terminal-event revocation, amendment-independent card preparation, and consistent await/TTL fences.

- [ ] **Step 1: Write the close/resolved race regressions**

Use an injected deferred `realpath` for the final post-response snapshot:

```ts
const callback = manager.onAction(alwaysExactAction);
await waitUntil(() => responses.length === 1);
await waitUntil(() => finalRealpath.started);
manager.close();
finalRealpath.resolve(canonicalCwd);
await callback;

expect(store.findApprovalRule(projectRef, fingerprint, method, "once")).toBeNull();
expect(responses).toHaveLength(1);
```

Repeat with `manager.onServerRequestResolved(requestId)` instead of `close()`. Add a two-manager/two-Store variant so the terminal fence is durable rather than merely an in-memory state check.

- [ ] **Step 2: Run the race tests and verify RED**

Run:

```bash
pnpm exec vitest run apps/bridge/test/approvals.test.ts -t "does not create exact authority after"
```

Expected: FAIL because the current post-response continuation calls `saveApprovalRule()` after terminal closure.

- [ ] **Step 3: Split protocol amendment preparation from local exact preparation**

Refactor notification preparation to choose the capability before filesystem work:

```ts
const hasProtocolAmendment = proposedExecpolicyAmendment !== null;
const exactOperation = hasProtocolAmendment
  ? null
  : await this.#prepareLocalExactOperation(params, mapping, pendingFence);
```

Add a test whose injected `realpath` never resolves:

```ts
await expect(manager.onNotification(commandWithAmendment)).resolves.toEqual({ handled: true });
expect(realpath).not.toHaveBeenCalled();
expect(sentCard.buttons()).toContain("always-allow");
```

- [ ] **Step 4: Add one shared post-await fence**

Implement:

```ts
#approvalFence(pending: PendingApproval, expectedState: PendingApproval["state"]):
  { ok: true; mapping: ActiveMapping } | { ok: false; reason: "terminal" | "expired" | "mapping_changed" }
```

Call it after every `realpath`, card send, response write, and other awaited approval boundary. It must check exact state, `now < expiresAt`, exact active mapping identity, and active App Server generation.

Add a fake-clock test that advances past `expiresAt` while the pre-card `realpath` is pending and asserts `sendApprovalCard` is never called.

- [ ] **Step 5: Replace direct rule persistence with the Store state machine**

For `always-allow-exact`:

```ts
const claim = store.claimExactApprovalResponse(claimInput);
if (!claim.claimed) return { accepted: false, reason: "unresolved" };

const write = await respondToApprovalAsync(requestId, onceResponse);
if (!store.markExactApprovalResponseWritten(requestRef, generationRef, ownerToken, now())) {
  return { accepted: true }; // response is terminal; no replay and no rule
}

const finalSnapshot = await resolveTrustedCanonicalCwd(sourceCwd, realpathWithDeadline);
const result = finalSnapshot === null
  ? (store.revokeExactApprovalCommit(requestRef, generationRef, "cwd_unavailable", now()), { committed: false })
  : store.commitExactRuleFromApproval(finalCommitInput(finalSnapshot));
```

Delete the direct `saveApprovalRule()` call from `#respondAndFinalize()`. Manual non-exact and auto-existing-rule decisions continue using the shared response transport state machine but never create a rule.

- [ ] **Step 6: Wire every terminal path to durable revocation**

Update:

- `close()` → `revokeExactApprovalGeneration(currentGeneration, "close")`;
- `serverRequest/resolved` → `revokeExactApprovalCommit(requestRef, generation, "server_resolved")`;
- expiry → revoke exact request with `expired`;
- mapping/freeze/replacement fence failure → revoke with `mapping_changed`;
- disconnected-generation recovery → revoke the exact known generation before marking approval intents `needs_confirmation`.

Each path must update in-memory state after the Store result, not as the sole fence.

- [ ] **Step 7: Add response-success/bookkeeping-failure and crash recovery tests**

Cover:

```ts
expect(responses).toHaveLength(1);
expect(rule).toBeNull();
expect(replayedCallback.accepted).toBe(false);
```

for:

- response callback success followed by Store commit throw;
- response callback success followed by audit throw;
- restart with a `response_written` commit record;
- final cwd mismatch;
- mapping replacement;
- generation close;
- TTL expiry.

Recovery may mark `needs_confirmation` or `completed_without_rule`, but it must never replay the response or synthesize a rule.

- [ ] **Step 8: Verify privacy and current exact-rule auto approval**

Add assertions that cards, intent payloads, commit rows, rules, and audit JSON contain none of:

```ts
[rawCommand, rawCwd, rawProjectPath, appServerGeneration, secretValue]
```

Retain tests proving an already committed rule auto-approves only when current request capability still includes once, the mapping/generation/TTL are current, and a fresh filesystem-canonical cwd produces the same fingerprint.

- [ ] **Step 9: Run focused and affected verification**

Run:

```bash
pnpm exec vitest run \
  apps/bridge/test/approvals.test.ts \
  apps/bridge/test/main.test.ts \
  packages/core/test/store.test.ts \
  packages/codex/test/json-rpc-client.test.ts \
  packages/codex/test/app-server.test.ts \
  packages/feishu/test/approval-card.test.ts
pnpm --filter @codex-feishu/core typecheck
pnpm --filter @codex-feishu/codex typecheck
pnpm --filter @codex-feishu/bridge typecheck
pnpm --filter @codex-feishu/feishu typecheck
git diff --check
```

Expected: all focused tests and all four typechecks PASS.

- [ ] **Step 10: Commit Task 2**

```bash
git add apps/bridge/src/approvals.ts apps/bridge/src/main.ts apps/bridge/test/approvals.test.ts apps/bridge/test/main.test.ts
git commit -m "fix: commit exact approval rules transactionally"
```

---

### Task 3: Verify the architectural fix and close Task 11

**Files:**
- Modify: `.superpowers/sdd/2026-08-12-codex-feishu-sync-implementation/task-11-report.md` (git-ignored execution report)
- Modify: `.superpowers/sdd/2026-08-12-codex-feishu-sync-implementation/progress.md` (git-ignored execution ledger)

**Interfaces:**
- Consumes: Tasks 1–2 commits and the original Task 11 brief.
- Produces: fresh whole-workspace evidence and a clean independent Task 11 review gate before Task 12 starts.

- [ ] **Step 1: Run full automated verification**

Run:

```bash
pnpm test
pnpm typecheck
pnpm build
pnpm validate:plugin
git diff --check
git status --short --branch
```

Expected: all commands PASS and the tracked worktree is clean.

- [ ] **Step 2: Generate a scoped review package**

Use the pre-Task-1 base and final Task-2 head:

```bash
PLAN_FILE=docs/superpowers/plans/2026-08-13-transactional-approval-rule-commit.md
$HOME/.codex/plugins/cache/openai-curated-remote/superpowers/6.2.0/skills/subagent-driven-development/scripts/review-package \
  "$PLAN_FILE" "$BASE_SHA" "$HEAD_SHA"
```

The independent reviewer must explicitly adjudicate:

- close/resolved versus final `realpath` ordering;
- cross-connection revoke/commit ordering;
- response success with later bookkeeping failure;
- protocol amendment independence from local filesystem work;
- pre-card TTL fencing;
- crash recovery from `response_written`;
- raw-data absence in all persistence and outbound artifacts.

- [ ] **Step 3: Update the Task 11 ledger/report**

Record the architectural decision, both commits, RED/GREEN evidence, full verification counts, reviewer verdict, and the remaining fd/inode protocol limitation. Mark Task 11 complete only if no Critical or Important finding remains.

- [ ] **Step 4: Continue the main implementation plan**

Resume at Task 12 of `docs/superpowers/plans/2026-08-12-codex-feishu-sync-implementation.md`. Do not start Task 12 while the architectural review has an open load-bearing finding.
