import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { SyncStore } from "../src/store/store.js";

const openStores: SyncStore[] = [];
const temporaryDirectories: string[] = [];

function openStore(path = ":memory:"): SyncStore {
  const store = SyncStore.open(path);
  openStores.push(store);
  return store;
}

function schemaVersion(db: Database.Database): number {
  return db.pragma("user_version", { simple: true }) as number;
}

function tableColumns(db: Database.Database, table: string): string[] {
  return db
    .prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`)
    .all(table)
    .map((row) => (row as { name: string }).name);
}

const exactApprovalProjectKey = "/private/project-key";
const exactApprovalCwd = "/private/workspace";
const exactApprovalProjectRef = `project:${"c".repeat(64)}`;
const exactApprovalFingerprint = "d".repeat(64);
const exactApprovalCwdFingerprint = "e".repeat(64);
const exactApprovalProtocolMethod = "item/commandExecution/requestApproval";

function prepareExactApproval(store: SyncStore, requestDigit = "a", generationDigit = "b") {
  const requestRef = `approval-request:${requestDigit.repeat(64)}`;
  const approvalGenerationRef = `approval-generation:${generationDigit.repeat(64)}`;
  const threadId = "thr-exact-approval";
  const chatId = "oc-exact-approval";
  const ownerToken = "approval-response-owner";
  store.bindThreadChat({
    threadId,
    chatId,
    projectKey: exactApprovalProjectKey,
    cwd: exactApprovalCwd,
  });
  store.recordApprovalIntent({
    requestRef,
    approvalGenerationRef,
    payload: { requestRef },
    createdAt: 1,
  });
  return {
    requestRef,
    approvalGenerationRef,
    ownerToken,
    claim: {
      requestRef,
      approvalGenerationRef,
      ownerToken,
      projectKey: exactApprovalProjectKey,
      projectRef: exactApprovalProjectRef,
      threadId,
      chatId,
      expectedMappingCwd: exactApprovalCwd,
      mappingCwdFingerprint: exactApprovalCwdFingerprint,
      operationFingerprint: exactApprovalFingerprint,
      protocolMethod: exactApprovalProtocolMethod,
      expiresAt: 100,
      now: 10,
    },
    finalize: {
      requestRef,
      approvalGenerationRef,
      ownerToken,
      projectKey: exactApprovalProjectKey,
      projectRef: exactApprovalProjectRef,
      threadId,
      chatId,
      expectedMappingCwd: exactApprovalCwd,
      mappingCwdFingerprint: exactApprovalCwdFingerprint,
      finalOperationFingerprint: exactApprovalFingerprint,
      protocolMethod: exactApprovalProtocolMethod,
      now: 30,
    },
  };
}

async function raceAtBarrier<A, B>(left: () => A, right: () => B): Promise<[A, B]> {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = async <T>(operation: () => T): Promise<T> => {
    await barrier;
    return operation();
  };
  const result = Promise.all([run(left), run(right)]);
  release();
  return result;
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    store.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("SyncStore", () => {
  it("lists only reply cards that are still processing", () => {
    const store = openStore();
    store.saveReplyCardDelivery({ turnId: "turn-running", chunkIndex: 0, cardId: "card-running", messageId: "om-running" });
    store.saveReplyCardDelivery({ turnId: "turn-finished", chunkIndex: 0, cardId: "card-finished", messageId: "om-finished" });
    store.markReplyCardStreamState("turn-finished", "completed");

    expect(store.listProcessingReplyTurnIds()).toEqual(["turn-running"]);
    expect(() => store.listProcessingReplyTurnIds(0)).toThrow(/positive safe integer/u);
  });

  it("reconciles reply cards whose durable desktop reply already completed", () => {
    // Break caught: a process can complete the visible Feishu mutation and its
    // durable intent, then exit before marking the local reply-card row.
    const store = openStore();
    store.saveReplyCardDelivery({ turnId: "turn-completed", chunkIndex: 0, cardId: "card-completed", messageId: "om-completed" });
    store.saveReplyCardDelivery({ turnId: "turn-pending", chunkIndex: 0, cardId: "card-pending", messageId: "om-pending" });
    store.recordOutboundIntent({
      idempotencyKey: "desktop-reply:thr-1:turn-completed",
      kind: "desktop-reply",
      payload: {},
    });
    store.completeOutboundIntent("desktop-reply:thr-1:turn-completed", {});
    store.recordOutboundIntent({
      idempotencyKey: "desktop-reply:thr-1:turn-pending",
      kind: "desktop-reply",
      payload: {},
    });

    expect(store.reconcileCompletedReplyCardStates()).toBe(1);
    expect(store.findReplyCardDeliveries("turn-completed")).toEqual([
      expect.objectContaining({ streamState: "completed" }),
    ]);
    expect(store.findReplyCardDeliveries("turn-pending")).toEqual([
      expect.objectContaining({ streamState: "processing" }),
    ]);
    expect(store.reconcileCompletedReplyCardStates()).toBe(0);
  });

  it("can advance a reply-card sequence above a remote recovery floor", () => {
    const store = openStore();
    store.saveReplyCardDelivery({ turnId: "turn-floor", chunkIndex: 0, cardId: "card-floor", messageId: "om-floor" });

    expect(store.claimReplyCardSequence("turn-floor", "card-floor", 1_800_000_000)).toBe(1_800_000_000);
    expect(store.claimReplyCardSequence("turn-floor", "card-floor", 1_800_000_000)).toBe(1_800_000_001);
    expect(() => store.claimReplyCardSequence("turn-floor", "card-floor", 0)).toThrow(/positive int32/u);
  });

  it("moves legacy reply cards to a safe sequence range before updating them", () => {
    // Break caught: an installed card has already used remote sequence values,
    // but a restarted bridge allocates sequence 1 from its zeroed local row.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-schema-v14-reply-sequence-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const legacy = openStore(path);
    legacy.saveReplyCardDelivery({
      turnId: "turn-existing",
      chunkIndex: 0,
      cardId: "card-existing",
      messageId: "om-existing",
    });
    legacy.close();
    openStores.splice(openStores.indexOf(legacy), 1);

    const raw = new Database(path);
    raw.pragma("user_version = 14");
    raw.close();

    const migrated = openStore(path);
    expect(migrated.claimReplyCardSequence("turn-existing", "card-existing")).toBe(1_000_000_001);
  });

  it("migrates exact approval rule commits to schema v14", () => {
    // Break caught: an approval response can be written without a durable,
    // privacy-preserving transaction record fencing the eventual exact rule.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-schema-v14-approval-commit-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const migrated = openStore(path);
    migrated.close();
    openStores.splice(openStores.indexOf(migrated), 1);

    const db = new Database(path, { readonly: true });
    expect(schemaVersion(db)).toBe(24);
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
    db.close();
  });

  it("fails closed existing pending approval intents during the schema v14 migration", () => {
    // Break caught: an approval request already pending before the durable
    // commit state machine existed can be claimed without a v14 snapshot.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-schema-v13-pending-approval-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const existing = openStore(path);
    const scenario = prepareExactApproval(existing);
    existing.close();
    openStores.splice(openStores.indexOf(existing), 1);

    const legacy = new Database(path);
    legacy.exec("DROP TABLE approval_rule_commits");
    legacy.pragma("user_version = 13");
    legacy.close();

    const migrated = openStore(path);
    expect(migrated.findApprovalIntent(scenario.requestRef, scenario.approvalGenerationRef)?.state).toBe(
      "needs_confirmation",
    );
    const raw = new Database(path, { readonly: true });
    expect(raw.prepare("SELECT COUNT(*) AS count FROM approval_rule_commits").get()).toEqual({ count: 0 });
    raw.close();
  });

  it("migrates an existing schema-v1 database to persistent hook deliveries", () => {
    // Break caught: bumping the fresh schema without upgrading databases already installed at version 1.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-schema-v1-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE pending_inputs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        claimed_at INTEGER
      )
    `);
    legacy.pragma("user_version = 1");
    legacy.close();

    const migrated = openStore(path);
    migrated.close();
    openStores.splice(openStores.indexOf(migrated), 1);

    const raw = new Database(path, { readonly: true });
    expect(raw.pragma("user_version", { simple: true })).toBe(24);
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hook_deliveries'").get(),
    ).toEqual({ name: "hook_deliveries" });
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_rename_operations'").get(),
    ).toEqual({ name: "chat_rename_operations" });
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_mode_challenges'").get(),
    ).toEqual({ name: "project_mode_challenges" });
    raw.close();
  });

  it("migrates legacy approval intents without retaining raw generation keys", () => {
    // Break caught: schema v12 approval rows retaining delimiter-ambiguous raw
    // generations or remaining eligible for automatic recovery after upgrade.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-schema-v12-approval-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE pending_inputs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        claimed_at INTEGER
      );
      CREATE TABLE outbound_intents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'needs_confirmation')),
        result_json TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      INSERT INTO outbound_intents (idempotency_key, kind, payload_json, state, created_at)
      VALUES
        ('feishu-approval:raw-generation:string:req', 'feishu-approval', '{}', 'pending', 1),
        ('feishu-approval:legacy:0000000000000001', 'send-message', '{}', 'pending', 2),
        ('ordinary-pending', 'send-message', '{}', 'pending', 3);
    `);
    legacy.pragma("user_version = 12");
    legacy.close();

    const migrated = openStore(path);
    migrated.close();
    openStores.splice(openStores.indexOf(migrated), 1);

    const raw = new Database(path, { readonly: true });
    const approval = raw.prepare(`
      SELECT idempotency_key, approval_generation_ref, state
      FROM outbound_intents WHERE kind = 'feishu-approval'
    `).get() as { idempotency_key: string; approval_generation_ref: string | null; state: string };
    expect(approval.idempotency_key).not.toContain("raw-generation");
    expect(approval.approval_generation_ref).toBeNull();
    expect(approval.state).toBe("needs_confirmation");
    expect(raw.prepare("SELECT kind FROM outbound_intents WHERE idempotency_key = 'feishu-approval:legacy:0000000000000001'").get()).toEqual({ kind: "send-message" });
    expect(raw.prepare("SELECT state FROM outbound_intents WHERE idempotency_key = 'ordinary-pending'").get()).toEqual({ state: "pending" });
    raw.close();
  });

  it("persists exact user-authored Feishu message IDs across restarts", () => {
    // Break caught: a desktop prompt mirrored through the owner's Feishu
    // identity comes back through WebSocket/history and starts a second turn.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-owner-message-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    expect(first.isDesktopMirrorMessage("om-desktop-1")).toBe(false);
    first.recordDesktopMirrorMessage("om-desktop-1", 123);
    expect(first.isDesktopMirrorMessage("om-desktop-1")).toBe(true);
    first.close();
    openStores.splice(openStores.indexOf(first), 1);

    const restarted = openStore(path);
    expect(restarted.isDesktopMirrorMessage("om-desktop-1")).toBe(true);
    expect(restarted.isDesktopMirrorMessage("om-other")).toBe(false);
  });

  it("queries and transitions pending approval intents by exact generation reference", () => {
    // Break caught: prefix matching generation `g` also selecting `g:child`,
    // or a close/recovery scan modifying another live manager's intent.
    const store = openStore();
    const parentRef = `approval-generation:${"1".repeat(64)}`;
    const childRef = `approval-generation:${"2".repeat(64)}`;
    const parentRequest = `approval-request:${"a".repeat(64)}`;
    const childRequest = `approval-request:${"b".repeat(64)}`;
    expect(store.recordApprovalIntent({ requestRef: parentRequest, approvalGenerationRef: parentRef, payload: { requestRef: parentRequest }, createdAt: 1 }).inserted).toBe(true);
    expect(store.recordApprovalIntent({ requestRef: childRequest, approvalGenerationRef: childRef, payload: { requestRef: childRequest }, createdAt: 2 }).inserted).toBe(true);
    expect(store.recordApprovalIntent({ requestRef: childRequest, approvalGenerationRef: childRef, payload: { requestRef: childRequest }, createdAt: 2 }).inserted).toBe(false);

    expect(store.findPendingApprovalIntents(parentRef).map((intent) => intent.idempotencyKey)).toEqual([parentRequest]);
    expect(store.markPendingApprovalGenerationNeedsConfirmation(parentRef)).toBe(1);
    expect(store.findApprovalIntent(parentRequest, parentRef)?.state).toBe("needs_confirmation");
    expect(store.findApprovalIntent(childRequest, childRef)?.state).toBe("pending");
    expect(store.findApprovalIntent(childRequest, parentRef)).toBeNull();
    expect(store.completeApprovalIntent(childRequest, childRef, { decision: "accept" }, 3).completed).toBe(true);
    expect(store.completeApprovalIntent(childRequest, childRef, { decision: "accept" }, 4).completed).toBe(false);
  });

  it("releases only an unsent approval reservation for a safe delivery retry", () => {
    // Break caught: a rejected Feishu card leaves the request permanently
    // deduplicated, or cleanup deletes an approval whose response was claimed.
    const store = openStore();
    const requestRef = `approval-request:${"8".repeat(64)}`;
    const generationRef = `approval-generation:${"9".repeat(64)}`;
    store.recordApprovalIntent({ requestRef, approvalGenerationRef: generationRef, payload: {}, createdAt: 1 });

    expect(store.releaseUnsentApprovalIntent(requestRef, generationRef)).toBe(true);
    expect(store.findApprovalIntent(requestRef, generationRef)).toBeNull();

    const claimed = prepareExactApproval(store, "6", "7");
    expect(store.claimExactApprovalResponse(claimed.claim).claimed).toBe(true);
    expect(store.releaseUnsentApprovalIntent(claimed.requestRef, claimed.approvalGenerationRef)).toBe(false);
    expect(store.findApprovalIntent(claimed.requestRef, claimed.approvalGenerationRef)?.state).toBe("pending");
  });

  it("persists approval card delivery and terminal-update state across restart", () => {
    // Break caught: a process restart losing the message ID needed to remove
    // buttons from a completed or expired Feishu approval card.
    const store = openStore();
    const requestRef = `approval-request:${"4".repeat(64)}`;
    const generationRef = `approval-generation:${"5".repeat(64)}`;
    store.recordApprovalIntent({
      requestRef, approvalGenerationRef: generationRef,
      payload: { expiresAt: 100, threadId: "thr-card" }, createdAt: 1,
    });

    expect(store.recordApprovalCardDelivery(requestRef, generationRef, "om-card", "card-entity")).toBe(true);
    expect(store.listUnterminalizedApprovalCardDeliveries()).toEqual([expect.objectContaining({
      requestRef, approvalGenerationRef: generationRef, messageId: "om-card",
      cardId: "card-entity",
      expiresAt: 100, state: "pending",
    })]);
    expect(store.markApprovalCardTerminalUpdated(requestRef, generationRef)).toBe(true);
    expect(store.listUnterminalizedApprovalCardDeliveries()).toEqual([]);
  });

  it("persists approval-card turn completion until the visible card is updated", () => {
    // Break caught: a process restart forgetting that an allowed approval's
    // task already ended, leaving the card permanently labelled as running.
    const store = openStore();
    const requestRef = `approval-request:${"a".repeat(64)}`;
    const generationRef = `approval-generation:${"b".repeat(64)}`;
    store.recordApprovalIntent({
      requestRef,
      approvalGenerationRef: generationRef,
      payload: { expiresAt: 100, threadId: "thr-card", turnId: "turn-card", chatId: "oc-card" },
      createdAt: 1,
    });
    store.recordApprovalCardDelivery(requestRef, generationRef, "om-card", "card-entity");
    store.completeApprovalIntent(requestRef, generationRef, { decision: "allow-once" }, 2);

    expect(store.markApprovalTurnCompleted("oc-card", "turn-card")).toBe(1);
    expect(store.listUnfinishedApprovalTurnCards()).toEqual([
      expect.objectContaining({ requestRef, approvalGenerationRef: generationRef, messageId: "om-card", cardId: "card-entity" }),
    ]);
    expect(store.markApprovalTurnCardUpdated(requestRef, generationRef)).toBe(true);
    expect(store.listUnfinishedApprovalTurnCards()).toEqual([]);
  });

  it("leaves an approval request lease untouched when its generation does not match", () => {
    // Break caught: exact-row UPDATE missing while a request-only cleanup
    // still deleted another generation's lease before throwing.
    const store = openStore();
    const requestRef = `approval-request:${"c".repeat(64)}`;
    const generationRef = `approval-generation:${"3".repeat(64)}`;
    const wrongGenerationRef = `approval-generation:${"4".repeat(64)}`;
    store.recordApprovalIntent({ requestRef, approvalGenerationRef: generationRef, payload: {}, createdAt: 1 });
    expect(store.claimOutboundIntentAttempt({
      intent: { idempotencyKey: requestRef, kind: "feishu-approval", payload: {} },
      ownerToken: "lease-owner", now: 1, leaseExpiresAt: 100,
    }).acquired).toBe(true);

    expect(() => store.markApprovalIntentNeedsConfirmation(requestRef, wrongGenerationRef)).toThrow(/Unknown approval intent/u);
    expect(store.renewOutboundIntentAttempt(requestRef, "lease-owner", 101)).toBe(true);
    expect(() => store.completeApprovalIntent(requestRef, wrongGenerationRef, {}, 2)).toThrow(/Unknown approval intent/u);
    expect(store.renewOutboundIntentAttempt(requestRef, "lease-owner", 102)).toBe(true);
    expect(store.findApprovalIntent(requestRef, generationRef)?.state).toBe("pending");
  });

  it("commits an exact approval rule only after its claimed response is written", () => {
    // Break caught: a caller can save a permanent rule before it has durably
    // won the exact response generation and completed the external write.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-exact-approval-success-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const store = openStore(path);
    const scenario = prepareExactApproval(store);

    expect(store.claimExactApprovalResponse(scenario.claim)).toEqual({ claimed: true });
    expect(
      store.claimExactApprovalResponse({ ...scenario.claim, ownerToken: "peer-response-owner" }),
    ).toEqual({ claimed: false });
    expect(
      store.markExactApprovalResponseWritten(
        scenario.requestRef,
        scenario.approvalGenerationRef,
        "peer-response-owner",
        20,
      ),
    ).toBe(false);
    expect(
      store.markExactApprovalResponseWritten(
        scenario.requestRef,
        scenario.approvalGenerationRef,
        scenario.ownerToken,
        20,
      ),
    ).toBe(true);
    expect(store.commitExactRuleFromApproval(scenario.finalize)).toEqual({ committed: true });
    expect(
      store.findApprovalRule(
        exactApprovalProjectRef,
        exactApprovalFingerprint,
        exactApprovalProtocolMethod,
        "once",
      ),
    ).toEqual({
      projectRef: exactApprovalProjectRef,
      fingerprint: exactApprovalFingerprint,
      decision: "allow",
      protocolMethod: exactApprovalProtocolMethod,
      decisionFamily: "once",
      createdAt: 30,
    });
    expect(store.findApprovalIntent(scenario.requestRef, scenario.approvalGenerationRef)?.state).toBe("completed");
    expect(
      store.findApprovalRule(
        exactApprovalProjectRef,
        exactApprovalFingerprint,
        "item/fileChange/requestApproval",
        "once",
      ),
    ).toBeNull();
    expect(
      store.findApprovalRule(
        exactApprovalProjectRef,
        exactApprovalFingerprint,
        exactApprovalProtocolMethod,
        "session",
      ),
    ).toBeNull();

    const raw = new Database(path, { readonly: true });
    const commitRow = raw
      .prepare("SELECT * FROM approval_rule_commits WHERE request_ref = ?")
      .get(scenario.requestRef) as { approval_generation_ref: string };
    expect(commitRow.approval_generation_ref).toMatch(/^approval-generation:[a-f0-9]{64}$/u);
    const persistedCommit = JSON.stringify(commitRow);
    expect(persistedCommit).not.toContain(exactApprovalProjectKey);
    expect(persistedCommit).not.toContain(exactApprovalCwd);
    expect(persistedCommit).not.toContain("raw-command");
    expect(persistedCommit).not.toContain("raw-app-server-generation");
    raw.close();
  });

  it("claims an exact approval response only for an unexpired pending intent and live mapping snapshot", () => {
    // Break caught: a stale request, generation, chat/thread/project mapping,
    // or desktop cwd can acquire authority to answer and later save a rule.
    const store = openStore();
    const scenario = prepareExactApproval(store);
    const wrongGenerationRef = `approval-generation:${"f".repeat(64)}`;

    expect(store.claimExactApprovalResponse({ ...scenario.claim, expiresAt: 10 })).toEqual({ claimed: false });
    expect(store.claimExactApprovalResponse({ ...scenario.claim, approvalGenerationRef: wrongGenerationRef })).toEqual({ claimed: false });
    expect(store.claimExactApprovalResponse({ ...scenario.claim, projectKey: "/private/other-project" })).toEqual({ claimed: false });
    expect(store.claimExactApprovalResponse({ ...scenario.claim, threadId: "thr-other" })).toEqual({ claimed: false });
    expect(store.claimExactApprovalResponse({ ...scenario.claim, chatId: "oc-other" })).toEqual({ claimed: false });
    expect(store.claimExactApprovalResponse({ ...scenario.claim, expectedMappingCwd: "/private/other-cwd" })).toEqual({ claimed: false });
    expect(store.claimExactApprovalResponse(scenario.claim)).toEqual({ claimed: true });
  });

  it.each([
    {
      name: "response has not been written",
      expectedReason: "wrong_state" as const,
      prepare: (_store: SyncStore, _scenario: ReturnType<typeof prepareExactApproval>) => undefined,
      finalize: (scenario: ReturnType<typeof prepareExactApproval>) => scenario.finalize,
    },
    {
      name: "the response owner changed",
      expectedReason: "lost_owner" as const,
      prepare: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.markExactApprovalResponseWritten(scenario.requestRef, scenario.approvalGenerationRef, scenario.ownerToken, 20);
      },
      finalize: (scenario: ReturnType<typeof prepareExactApproval>) => ({ ...scenario.finalize, ownerToken: "peer-response-owner" }),
    },
    {
      name: "the approval generation changed",
      expectedReason: "wrong_state" as const,
      prepare: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.markExactApprovalResponseWritten(scenario.requestRef, scenario.approvalGenerationRef, scenario.ownerToken, 20);
      },
      finalize: (scenario: ReturnType<typeof prepareExactApproval>) => ({ ...scenario.finalize, approvalGenerationRef: `approval-generation:${"f".repeat(64)}` }),
    },
    {
      name: "the claim expired",
      expectedReason: "expired" as const,
      prepare: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.markExactApprovalResponseWritten(scenario.requestRef, scenario.approvalGenerationRef, scenario.ownerToken, 20);
      },
      finalize: (scenario: ReturnType<typeof prepareExactApproval>) => ({ ...scenario.finalize, now: 100 }),
    },
    {
      name: "the mapping cwd fingerprint changed",
      expectedReason: "snapshot_changed" as const,
      prepare: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.markExactApprovalResponseWritten(scenario.requestRef, scenario.approvalGenerationRef, scenario.ownerToken, 20);
      },
      finalize: (scenario: ReturnType<typeof prepareExactApproval>) => ({ ...scenario.finalize, mappingCwdFingerprint: "1".repeat(64) }),
    },
    {
      name: "the final operation fingerprint changed",
      expectedReason: "snapshot_changed" as const,
      prepare: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.markExactApprovalResponseWritten(scenario.requestRef, scenario.approvalGenerationRef, scenario.ownerToken, 20);
      },
      finalize: (scenario: ReturnType<typeof prepareExactApproval>) => ({ ...scenario.finalize, finalOperationFingerprint: "2".repeat(64) }),
    },
  ])("does not commit an exact approval rule when $name", ({ expectedReason, prepare, finalize }) => {
    const store = openStore();
    const scenario = prepareExactApproval(store);
    expect(store.claimExactApprovalResponse(scenario.claim)).toEqual({ claimed: true });
    prepare(store, scenario);

    expect(store.commitExactRuleFromApproval(finalize(scenario))).toEqual({ committed: false, reason: expectedReason });
    expect(
      store.findApprovalRule(
        exactApprovalProjectRef,
        exactApprovalFingerprint,
        exactApprovalProtocolMethod,
        "once",
      ),
    ).toBeNull();
  });

  it.each([
    {
      name: "chat",
      mutate: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.markChatMappingState(scenario.claim.chatId, "inactive");
        store.bindThreadChat({
          threadId: scenario.claim.threadId,
          chatId: "oc-exact-approval-replacement",
          projectKey: scenario.claim.projectKey,
          cwd: scenario.claim.expectedMappingCwd,
        });
      },
    },
    {
      name: "thread",
      mutate: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.markChatMappingState(scenario.claim.chatId, "inactive");
        store.bindThreadChat({
          threadId: "thr-exact-approval-replacement",
          chatId: scenario.claim.chatId,
          projectKey: scenario.claim.projectKey,
          cwd: scenario.claim.expectedMappingCwd,
        });
      },
    },
    {
      name: "project",
      mutate: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.bindThreadChat({
          threadId: scenario.claim.threadId,
          chatId: scenario.claim.chatId,
          projectKey: "/private/rebound-project",
          cwd: scenario.claim.expectedMappingCwd,
        });
      },
    },
    {
      name: "persisted cwd",
      mutate: (store: SyncStore, scenario: ReturnType<typeof prepareExactApproval>) => {
        store.bindThreadChat({
          threadId: scenario.claim.threadId,
          chatId: scenario.claim.chatId,
          projectKey: scenario.claim.projectKey,
          cwd: "/private/rebound-cwd",
        });
      },
    },
  ])("does not commit an exact approval rule after the active $name mapping changes", ({ mutate }) => {
    // Break caught: response completion authorizes a different live desktop
    // mapping than the exact snapshot that was claimed before the write.
    const store = openStore();
    const scenario = prepareExactApproval(store);
    expect(store.claimExactApprovalResponse(scenario.claim)).toEqual({ claimed: true });
    expect(
      store.markExactApprovalResponseWritten(
        scenario.requestRef,
        scenario.approvalGenerationRef,
        scenario.ownerToken,
        20,
      ),
    ).toBe(true);
    mutate(store, scenario);

    expect(store.commitExactRuleFromApproval(scenario.finalize)).toEqual({ committed: false, reason: "mapping_changed" });
    expect(
      store.findApprovalRule(
        exactApprovalProjectRef,
        exactApprovalFingerprint,
        exactApprovalProtocolMethod,
        "once",
      ),
    ).toBeNull();
  });

  it("revokes one exact approval commit or every commit in an exact generation", () => {
    // Break caught: close/recovery invalidation can target another generation,
    // or a revoked response remains eligible to create a permanent rule.
    const store = openStore();
    const first = prepareExactApproval(store, "3", "4");
    expect(store.claimExactApprovalResponse(first.claim)).toEqual({ claimed: true });
    expect(store.markExactApprovalResponseWritten(first.requestRef, first.approvalGenerationRef, first.ownerToken, 20)).toBe(true);
    expect(store.revokeExactApprovalCommit(first.requestRef, first.approvalGenerationRef, "close", 21)).toBe(true);
    expect(store.revokeExactApprovalCommit(first.requestRef, first.approvalGenerationRef, "duplicate-close", 22)).toBe(false);
    expect(store.commitExactRuleFromApproval(first.finalize)).toEqual({ committed: false, reason: "revoked" });

    const second = prepareExactApproval(store, "5", "6");
    expect(store.claimExactApprovalResponse(second.claim)).toEqual({ claimed: true });
    expect(store.revokeExactApprovalGeneration(`approval-generation:${"7".repeat(64)}`, "wrong-generation", 21)).toBe(0);
    expect(store.revokeExactApprovalGeneration(second.approvalGenerationRef, "generation-closed", 21)).toBe(1);
    expect(store.markExactApprovalResponseWritten(second.requestRef, second.approvalGenerationRef, second.ownerToken, 22)).toBe(false);
    expect(store.commitExactRuleFromApproval(second.finalize)).toEqual({ committed: false, reason: "revoked" });
    expect(store.findApprovalRule(exactApprovalProjectRef, exactApprovalFingerprint)).toBeNull();
  });

  it("serializes revoke-first exact approval finalization across two store connections", async () => {
    // Break caught: two processes both win independent read-then-write paths,
    // leaving a rule persisted after the same response generation was revoked.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-exact-approval-revoke-race-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const storeA = openStore(path);
    const storeB = openStore(path);
    const scenario = prepareExactApproval(storeA);
    expect(storeA.claimExactApprovalResponse(scenario.claim)).toEqual({ claimed: true });
    expect(storeA.markExactApprovalResponseWritten(scenario.requestRef, scenario.approvalGenerationRef, scenario.ownerToken, 30)).toBe(true);

    const [revoke, commit] = await raceAtBarrier(
      () => storeB.revokeExactApprovalCommit(scenario.requestRef, scenario.approvalGenerationRef, "close", 31),
      () => storeA.commitExactRuleFromApproval({ ...scenario.finalize, now: 31 }),
    );

    expect(Number(revoke) + Number(commit.committed)).toBe(1);
    expect(
      storeA.findApprovalRule(
        exactApprovalProjectRef,
        exactApprovalFingerprint,
        exactApprovalProtocolMethod,
        "once",
      ) !== null,
    ).toBe(commit.committed);
  });

  it("serializes commit-first exact approval finalization across two store connections", async () => {
    // Break caught: a late close can report that it revoked authority after
    // another connection already committed the exact permanent rule.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-exact-approval-commit-race-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const storeA = openStore(path);
    const storeB = openStore(path);
    const scenario = prepareExactApproval(storeA);
    expect(storeA.claimExactApprovalResponse(scenario.claim)).toEqual({ claimed: true });
    expect(storeA.markExactApprovalResponseWritten(scenario.requestRef, scenario.approvalGenerationRef, scenario.ownerToken, 30)).toBe(true);

    const [commit, revoke] = await raceAtBarrier(
      () => storeA.commitExactRuleFromApproval({ ...scenario.finalize, now: 31 }),
      () => storeB.revokeExactApprovalCommit(scenario.requestRef, scenario.approvalGenerationRef, "close", 31),
    );

    expect(Number(revoke) + Number(commit.committed)).toBe(1);
    expect(commit).toEqual({ committed: true });
    expect(revoke).toBe(false);
    expect(
      storeB.findApprovalRule(
        exactApprovalProjectRef,
        exactApprovalFingerprint,
        exactApprovalProtocolMethod,
        "once",
      ),
    ).not.toBeNull();
  });

  it("claims an inbound event or message only once", () => {
    // Break caught: retrying either a repeated Feishu event or the same message under a new event ID.
    const store = openStore();

    expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-1" })).toBe(true);
    expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-1" })).toBe(false);
    expect(store.claimInboundMessage({ eventId: "evt-2", messageId: "msg-1" })).toBe(false);
    expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-2" })).toBe(false);
  });

  it("enforces one active chat per thread and one active thread per chat", () => {
    // Break caught: allowing either side of an active thread/chat mapping to fan out.
    const store = openStore();

    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });

    expect(() =>
      store.bindThreadChat({ threadId: "thr-1", chatId: "oc-2", projectKey: "p-1" }),
    ).toThrow(/unique/i);
    expect(() =>
      store.bindThreadChat({ threadId: "thr-2", chatId: "oc-1", projectKey: "p-1" }),
    ).toThrow(/unique/i);
  });

  it("finds only the active thread mapped to a chat", () => {
    // Break caught: admitting Feishu input for an unknown or frozen chat, or losing its project identity.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-chat-lookup-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const store = openStore(path);
    store.bindThreadChat({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" });
    store.bindThreadChat({ threadId: "thr-frozen", chatId: "oc-frozen", projectKey: "p-frozen" });

    const raw = new Database(path);
    raw.prepare("UPDATE chats SET state = 'frozen' WHERE chat_id = ?").run("oc-frozen");
    raw.close();

    expect(store.findActiveThreadByChatId("oc-active")).toEqual({
      threadId: "thr-active",
      chatId: "oc-active",
      projectKey: "p-active",
    });
    expect(store.findActiveThreadByChatId("oc-frozen")).toBeNull();
    expect(store.findActiveThreadByChatId("oc-unknown")).toBeNull();
  });

  it("reactivates the same frozen thread and chat pair", () => {
    // Break caught: inserting a frozen exact pair again and colliding with the ordinary pair constraint.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-rebind-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    first.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });
    first.close();
    openStores.splice(openStores.indexOf(first), 1);

    const raw = new Database(path);
    raw.prepare("UPDATE chats SET state = 'frozen' WHERE thread_id = ? AND chat_id = ?").run("thr-1", "oc-1");
    raw.close();

    const reopened = openStore(path);
    expect(() =>
      reopened.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" }),
    ).not.toThrow();

    expect(() =>
      reopened.bindThreadChat({ threadId: "thr-1", chatId: "oc-2", projectKey: "p-1" }),
    ).toThrow(/unique/i);
  });

  it("records one outbound intent per idempotency key and completes that intent", () => {
    // Break caught: duplicate external sends or completing a different persisted intent.
    const store = openStore();
    const input = {
      idempotencyKey: "send-1",
      kind: "send-message",
      payload: { chatId: "oc-1", text: "hello" },
      createdAt: 100,
    };

    expect(store.recordOutboundIntent(input)).toEqual({
      ...input,
      state: "pending",
      result: null,
      completedAt: null,
    });
    expect(store.recordOutboundIntent({ ...input, payload: { ignored: true }, createdAt: 200 })).toEqual({
      ...input,
      state: "pending",
      result: null,
      completedAt: null,
    });
    expect(store.completeOutboundIntent("send-1", { messageId: "om-1" }, 300)).toEqual({
      ...input,
      state: "completed",
      result: { messageId: "om-1" },
      completedAt: 300,
    });
  });

  it("recovers a pending outbound intent after closing and reopening the database", () => {
    // Break caught: keeping pending intents only in process memory or losing them on database close.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-store-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    const input = {
      idempotencyKey: "recover-1",
      kind: "patch-card",
      payload: { cardId: "card-1", version: 2 },
      createdAt: 400,
    };

    first.recordOutboundIntent(input);
    first.close();
    openStores.splice(openStores.indexOf(first), 1);

    const reopened = openStore(path);
    expect(reopened.recordOutboundIntent({ ...input, payload: { ignored: true } })).toEqual({
      ...input,
      state: "pending",
      result: null,
      completedAt: null,
    });
  });

  it("persists needs-confirmation outbound intents without completing them", () => {
    // Break caught: an ambiguous external mutation becoming eligible for an automatic retry after restart.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat-1",
      kind: "create-chat",
      payload: { threadId: "thr-1" },
      createdAt: 100,
    });

    expect(store.markOutboundIntentNeedsConfirmation("create-chat-1")).toEqual({
      idempotencyKey: "create-chat-1",
      kind: "create-chat",
      payload: { threadId: "thr-1" },
      state: "needs_confirmation",
      result: null,
      createdAt: 100,
      completedAt: null,
    });
    expect(store.findOutboundIntent("create-chat-1")?.state).toBe("needs_confirmation");
  });

  it("looks up thread mappings and transitions bot-left or deleted chats out of active routing", () => {
    // Break caught: name reconciliation guessing a chat by reverse lookup or stale mappings continuing to accept input.
    const store = openStore();
    store.bindThreadChat({
      threadId: "thr-1",
      chatId: "oc-1",
      projectKey: "p-1",
      expectedName: "project | title",
    });

    expect(store.findThreadChatMapping("thr-1")).toEqual({
      threadId: "thr-1",
      chatId: "oc-1",
      projectKey: "p-1",
      expectedName: "project | title",
      state: "active",
    });
    expect(store.markChatMappingState("oc-1", "frozen")?.state).toBe("frozen");
    expect(store.findActiveThreadByChatId("oc-1")).toBeNull();
    expect(store.markChatMappingState("oc-1", "inactive")?.state).toBe("frozen");

    store.bindThreadChat({ threadId: "thr-2", chatId: "oc-2", projectKey: "p-2" });
    expect(store.markChatMappingState("oc-2", "inactive")?.state).toBe("inactive");
    expect(store.findActiveThreadByChatId("oc-2")).toBeNull();
  });

  it("moves a recently observed mapped task to the front of active mappings", () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-old", chatId: "oc-old", projectKey: "p-old" });
    store.bindThreadChat({ threadId: "thr-new", chatId: "oc-new", projectKey: "p-new" });

    expect(store.touchThreadObservation("thr-old", Number.MAX_SAFE_INTEGER - 1)).toBe(true);
    expect(store.touchThreadObservation("thr-missing", Number.MAX_SAFE_INTEGER)).toBe(false);

    expect(store.listActiveThreadChatMappings().map((mapping) => mapping.threadId)).toEqual(["thr-old", "thr-new"]);
  });

  it("claims one persisted outbound attempt lease and transfers it only after expiry", () => {
    // Break caught: two bridge processes both own and execute the same pending external mutation.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-outbound-lease-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    const second = openStore(path);
    const intent = {
      idempotencyKey: "create-chat-lease",
      kind: "create-chat",
      payload: { expectedName: "project | title" },
      createdAt: 100,
    };

    expect(
      first.claimOutboundIntentAttempt({ intent, ownerToken: "owner-1", now: 100, leaseExpiresAt: 1_100 }),
    ).toMatchObject({ acquired: true, isNew: true });
    expect(
      second.claimOutboundIntentAttempt({ intent, ownerToken: "owner-2", now: 101, leaseExpiresAt: 1_101 }),
    ).toMatchObject({ acquired: false, isNew: false });
    expect(
      second.claimOutboundIntentAttempt({ intent, ownerToken: "owner-2", now: 1_101, leaseExpiresAt: 2_101 }),
    ).toMatchObject({ acquired: true, isNew: false });

    expect(first.completeOutboundIntentAttempt("create-chat-lease", "owner-1", { chatId: "stale" }, 1_102)).toMatchObject({
      completed: false,
      intent: { state: "pending" },
    });
    expect(second.completeOutboundIntentAttempt("create-chat-lease", "owner-2", { chatId: "fresh" }, 1_103)).toMatchObject({
      completed: true,
      intent: { state: "completed", result: { chatId: "fresh" } },
    });
  });

  it("renews and releases an outbound attempt lease only for its current owner", () => {
    // Break caught: a live SDK request loses ownership, or a stale process extends/releases a transferred lease.
    const store = openStore();
    const intent = {
      idempotencyKey: "create-chat-heartbeat",
      kind: "create-chat",
      payload: { expectedName: "project | title" },
      createdAt: 100,
    };
    store.claimOutboundIntentAttempt({ intent, ownerToken: "owner-1", now: 100, leaseExpiresAt: 1_100 });

    expect(store.renewOutboundIntentAttempt("create-chat-heartbeat", "owner-1", 2_100)).toBe(true);
    expect(
      store.claimOutboundIntentAttempt({ intent, ownerToken: "owner-2", now: 1_101, leaseExpiresAt: 2_101 }).acquired,
    ).toBe(false);
    expect(
      store.claimOutboundIntentAttempt({ intent, ownerToken: "owner-2", now: 2_100, leaseExpiresAt: 3_100 }).acquired,
    ).toBe(true);
    expect(store.renewOutboundIntentAttempt("create-chat-heartbeat", "owner-1", 4_100)).toBe(false);
    expect(store.releaseOutboundIntentAttempt("create-chat-heartbeat", "owner-1")).toBe(false);
    expect(store.releaseOutboundIntentAttempt("create-chat-heartbeat", "owner-2")).toBe(true);
  });

  it("atomically aliases Feishu event/message identities to one leased attempt and releases both on reset", () => {
    // Break caught: event retries and message retries create independent turns,
    // or a pre-start failure permanently consumes only one half of dedup.
    const store = openStore();
    const input = {
      intent: { idempotencyKey: "feishu-turn:om-1", kind: "feishu-turn", payload: { phase: "starting" } },
      eventId: "evt-1", messageId: "om-1", ownerToken: "owner-1", now: 10, leaseExpiresAt: 100,
    };
    expect(store.claimInboundFeishuAttempt(input)).toMatchObject({ acquired: true, isNew: true });
    expect(store.claimInboundFeishuAttempt({ ...input, eventId: "evt-2", ownerToken: "owner-2", now: 11, leaseExpiresAt: 101 })).toMatchObject({ acquired: false, isNew: false });
    expect(store.claimInboundFeishuAttempt({ ...input, messageId: "om-2", ownerToken: "owner-2", now: 11, leaseExpiresAt: 101 })).toMatchObject({ acquired: false, isNew: false });
    expect(store.resetOutboundIntentAttempt("feishu-turn:om-1", "owner-1")).toBe(true);
    expect(store.claimInboundFeishuAttempt({ ...input, ownerToken: "owner-2", now: 12, leaseExpiresAt: 102 })).toMatchObject({ acquired: true, isNew: true });
  });

  it("rejects a split Feishu alias collision deterministically", () => {
    const store = openStore();
    store.claimInboundFeishuAttempt({ intent: { idempotencyKey: "feishu-turn:a", kind: "feishu-turn", payload: {} }, eventId: "evt-a", messageId: "om-a", ownerToken: "a", now: 1, leaseExpiresAt: 100 });
    store.claimInboundFeishuAttempt({ intent: { idempotencyKey: "feishu-turn:b", kind: "feishu-turn", payload: {} }, eventId: "evt-b", messageId: "om-b", ownerToken: "b", now: 1, leaseExpiresAt: 100 });
    expect(() => store.claimInboundFeishuAttempt({ intent: { idempotencyKey: "feishu-turn:c", kind: "feishu-turn", payload: {} }, eventId: "evt-a", messageId: "om-b", ownerToken: "c", now: 2, leaseExpiresAt: 102 })).toThrow(/aliases belong to different/i);
  });

  it("resets a definitively failed outbound attempt only for its current owner", () => {
    // Break caught: a Feishu validation failure leaves a permanent pending lease or a stale owner deletes live work.
    const store = openStore();
    const intent = {
      idempotencyKey: "create-chat-retry",
      kind: "create-chat",
      payload: { expectedName: "project | title" },
      createdAt: 100,
    };
    store.claimOutboundIntentAttempt({ intent, ownerToken: "owner-1", now: 100, leaseExpiresAt: 1_100 });

    expect(store.resetOutboundIntentAttempt("create-chat-retry", "wrong-owner")).toBe(false);
    expect(store.findOutboundIntent("create-chat-retry")?.state).toBe("pending");
    expect(store.resetOutboundIntentAttempt("create-chat-retry", "owner-1")).toBe(true);
    expect(store.findOutboundIntent("create-chat-retry")).toBeNull();
  });

  it("freezes either an active or inactive mapping terminally", () => {
    // Break caught: bot-leave racing a not-found transition leaves replacement creation enabled.
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-active", chatId: "oc-active", projectKey: "p" });
    store.bindThreadChat({ threadId: "thr-inactive", chatId: "oc-inactive", projectKey: "p" });
    store.markChatMappingState("oc-inactive", "inactive");

    expect(store.freezeChatMapping("oc-active")?.state).toBe("frozen");
    expect(store.freezeChatMapping("oc-inactive")?.state).toBe("frozen");
    expect(store.findChatMappingByChatId("oc-active")?.state).toBe("frozen");
    expect(store.findChatMappingByChatId("oc-inactive")?.state).toBe("frozen");
  });

  it("resolves a thread mapping by its newest row rather than an older state priority", () => {
    // Break caught: an old frozen chat resurfaces after a newer replacement becomes inactive.
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-old", projectKey: "p" });
    store.markChatMappingState("oc-old", "inactive");
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-replacement", projectKey: "p" });
    store.freezeChatMapping("oc-old");
    store.markChatMappingState("oc-replacement", "inactive");

    expect(store.findThreadChatMapping("thr-1")).toMatchObject({ chatId: "oc-replacement", state: "inactive" });
  });

  it("fences exact-chat remote mutations across store instances", () => {
    // Break caught: a cross-process freeze overlaps a remote rename or a rename starts after a committed freeze.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-chat-mutation-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    const second = openStore(path);
    first.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p" });

    expect(
      first.claimChatMutation({
        chatId: "oc-1",
        ownerToken: "rename-owner",
        kind: "rename",
        now: 100,
        leaseExpiresAt: 1_100,
      }),
    ).toBe(true);
    expect(
      second.claimChatMutation({
        chatId: "oc-1",
        ownerToken: "freeze-owner",
        kind: "freeze",
        now: 101,
        leaseExpiresAt: 1_101,
      }),
    ).toBe(false);
    expect(first.renewChatMutation("oc-1", "rename-owner", 2_100)).toBe(true);
    expect(first.releaseChatMutation("oc-1", "rename-owner")).toBe(true);
    expect(
      second.claimChatMutation({
        chatId: "oc-1",
        ownerToken: "freeze-owner",
        kind: "freeze",
        now: 102,
        leaseExpiresAt: 1_102,
      }),
    ).toBe(true);
    expect(second.freezeChatMappingWithMutation("oc-1", "freeze-owner")?.state).toBe("frozen");
    expect(
      first.claimChatMutation({
        chatId: "oc-1",
        ownerToken: "late-rename",
        kind: "rename",
        now: 103,
        leaseExpiresAt: 1_103,
      }),
    ).toBe(false);
  });

  it("keeps a running rename fenced after lease expiry and lets recovery revoke its pre-call generation", () => {
    // Break caught: treating lease expiry as operation completion lets freeze overlap a stalled compliant rename.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-chat-operation-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    const second = openStore(path);
    first.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p" });

    const operation = first.claimChatRenameOperation({
      chatId: "oc-1",
      ownerToken: "rename-owner",
      expectedName: "project | target",
      now: 100,
      leaseExpiresAt: 1_100,
    });
    expect(operation).toMatchObject({
      chatId: "oc-1",
      generation: 1,
      ownerToken: "rename-owner",
      expectedName: "project | target",
      state: "running",
      phase: "prepared",
      leaseExpiresAt: 1_100,
    });
    expect(
      second.claimChatMutation({
        chatId: "oc-1",
        ownerToken: "freeze-owner",
        kind: "freeze",
        now: 1_101,
        leaseExpiresAt: 2_101,
      }),
    ).toBe(false);

    expect(
      second.claimChatRenameRecovery({
        chatId: "oc-1",
        generation: 1,
        ownerToken: "freeze-owner",
        now: 1_101,
        leaseExpiresAt: 2_101,
      }),
    ).toMatchObject({ state: "running", phase: "prepared", recoveryOwnerToken: "freeze-owner" });
    expect(first.markChatRenameOperationIssued("oc-1", 1, "rename-owner")).toBe(false);
    expect(
      second.settleChatRenameOperation({
        chatId: "oc-1",
        generation: 1,
        ownerToken: "freeze-owner",
        state: "cancelled",
        completedAt: 1_102,
      }),
    ).toBe(true);
    expect(
      second.claimChatMutation({
        chatId: "oc-1",
        ownerToken: "freeze-owner",
        kind: "freeze",
        now: 1_102,
        leaseExpiresAt: 2_102,
      }),
    ).toBe(true);
  });

  it("atomically caches the exact Stop continuation while leaving the next input queued", () => {
    // Break caught: a replayed Stop claiming a second pending input instead of returning its persisted first result.
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-1", createdAt: 1, text: "first", attachments: [] });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-2", createdAt: 2, text: "second", attachments: [] });

    expect(
      store.claimStopHookDelivery({
        idempotencyKey: "Stop\u0000thr-1\u0000turn-1\u00000",
        threadId: "thr-1",
        allowContinuation: true,
        createdAt: 10,
      }),
    ).toEqual({ isNew: true, continuationPrompt: "first" });
    expect(
      store.claimStopHookDelivery({
        idempotencyKey: "Stop\u0000thr-1\u0000turn-1\u00000",
        threadId: "thr-1",
        allowContinuation: true,
        createdAt: 20,
      }),
    ).toEqual({ isNew: false, continuationPrompt: "first" });
    expect(
      store.claimStopHookDelivery({
        idempotencyKey: "Stop\u0000thr-1\u0000turn-2\u00000",
        threadId: "thr-1",
        allowContinuation: true,
        createdAt: 30,
      }),
    ).toEqual({ isNew: true, continuationPrompt: "second" });
  });

  it("uses compare-and-swap ownership for the stable IPC endpoint", () => {
    // Break caught: two bridge instances both publishing or an older owner releasing a newer owner's lease.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-ipc-lease-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    const second = openStore(path);

    expect(
      first.claimIpcEndpointLease({
        name: "hook",
        ownerToken: "owner-1",
        socketPath: "/run/bridge-owner-1.sock",
        expectedOwnerToken: null,
      }),
    ).toBe(true);
    expect(second.readIpcEndpointLease("hook")).toEqual({
      ownerToken: "owner-1",
      socketPath: "/run/bridge-owner-1.sock",
    });
    expect(
      second.claimIpcEndpointLease({
        name: "hook",
        ownerToken: "owner-2",
        socketPath: "/run/bridge-owner-2.sock",
        expectedOwnerToken: "stale-observation",
      }),
    ).toBe(false);
    expect(first.releaseIpcEndpointLease("hook", "owner-2")).toBe(false);
    expect(first.releaseIpcEndpointLease("hook", "owner-1")).toBe(true);
    expect(
      second.claimIpcEndpointLease({
        name: "hook",
        ownerToken: "owner-2",
        socketPath: "/run/bridge-owner-2.sock",
        expectedOwnerToken: null,
      }),
    ).toBe(true);
  });

  it("upserts project policy and appends audit events", () => {
    // Break caught: stale project access modes or audit writes that are not persisted through the store API.
    const store = openStore();

    expect(store.saveProjectPolicy({ projectKey: "p-1", accessMode: "read-only", updatedAt: 10 })).toEqual({
      projectKey: "p-1",
      accessMode: "read-only",
      updatedAt: 10,
    });
    expect(store.saveProjectPolicy({ projectKey: "p-1", accessMode: "workspace-write", updatedAt: 20 })).toEqual({
      projectKey: "p-1",
      accessMode: "workspace-write",
      updatedAt: 20,
    });
    expect(store.findProjectPolicy("p-1")).toEqual({
      projectKey: "p-1",
      accessMode: "workspace-write",
      updatedAt: 20,
    });
    expect(store.findProjectPolicy("missing-project")).toBeNull();
    expect(
      store.appendAuditEvent({
        kind: "policy-updated",
        projectKey: "p-1",
        details: { accessMode: "workspace-write" },
        createdAt: 20,
      }),
    ).toMatchObject({
      kind: "policy-updated",
      projectKey: "p-1",
      details: { accessMode: "workspace-write" },
      createdAt: 20,
    });
  });

  it("persists a per-task model preference", () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-model", chatId: "oc-model", projectKey: "p-model", cwd: "/repo" });
    expect(store.findThreadModelPreference("thr-model")).toBeNull();
    expect(store.saveThreadModelPreference({ threadId: "thr-model", model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast", updatedAt: 10 })).toEqual({
      threadId: "thr-model", model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast", processDisplayMode: "compact", inputMode: "queue", updatedAt: 10,
    });
    expect(store.findThreadModelPreference("thr-model")).toEqual({ threadId: "thr-model", model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast", processDisplayMode: "compact", inputMode: "queue", updatedAt: 10 });
    expect(store.saveThreadModelPreference({ threadId: "thr-model", model: "gpt-smart", updatedAt: 20 })).toEqual({
      threadId: "thr-model", model: "gpt-smart", reasoningEffort: null, serviceTier: null, processDisplayMode: "compact", inputMode: "queue", updatedAt: 20,
    });
    store.saveThreadModelPreference({ threadId: "thr-model", model: "gpt-smart", inputMode: "steer" });
    store.saveThreadModelPreference({ threadId: "thr-model", model: "gpt-fast" });
    expect(store.findThreadModelPreference("thr-model")?.inputMode).toBe("steer");
  });

  it("persists a reusable project avatar independently from a chat relation", () => {
    const store = openStore();
    store.setChatProjectAvatar({ chatId: "oc-avatar", projectKey: "project:one", imageKey: "img-1" });

    expect(store.findChatProjectAvatar("oc-avatar")).toEqual({
      chatId: "oc-avatar", projectKey: "project:one", imageKey: "img-1",
    });
    expect(store.findProjectGroupAvatar("project:one")).toEqual({ projectKey: "project:one", imageKey: "img-1" });
  });

  it("persists only opaque exact approval-rule fingerprints per project", () => {
    // Break caught: fallback rules being unable to match exactly or retaining a raw command/path.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-rule-"));
    temporaryDirectories.push(directory);
    const store = openStore(join(directory, "sync.sqlite"));
    store.saveApprovalRule({ projectRef: "project:abc", fingerprint: "a".repeat(64), decision: "allow", protocolMethod: "item/commandExecution/requestApproval", decisionFamily: "once", createdAt: 10 });
    expect(store.findApprovalRule("project:abc", "a".repeat(64))).toEqual({ projectRef: "project:abc", fingerprint: "a".repeat(64), decision: "allow", protocolMethod: "item/commandExecution/requestApproval", decisionFamily: "once", createdAt: 10 });
    expect(store.findApprovalRule("project:abc", "b".repeat(64))).toBeNull();
    const raw = new Database(join(directory, "sync.sqlite"), { readonly: true });
    expect(raw.prepare("SELECT name FROM pragma_table_info('approval_rules') ORDER BY cid").all().map((row) => (row as { name: string }).name)).toEqual(expect.arrayContaining([
      "project_ref", "fingerprint", "protocol_method", "decision_family",
    ]));
    expect(raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_rules'").get()).not.toMatchObject({ sql: expect.stringContaining("project_key") });
    expect(raw.prepare("SELECT project_ref, fingerprint, protocol_method, decision_family FROM approval_rules").get()).toEqual({ project_ref: "project:abc", fingerprint: "a".repeat(64), protocol_method: "item/commandExecution/requestApproval", decision_family: "once" });
    raw.close();
  });

  it("atomically consumes only the latest unexpired full-access challenge across store connections", () => {
    // Break caught: a peer downgrade being overwritten by a stale confirmation race.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-challenge-cas-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "sync.sqlite");
    const first = openStore(databasePath);
    const second = openStore(databasePath);
    first.bindThreadChat({ threadId: "thr-challenge", chatId: "oc-challenge", projectKey: "p-challenge", cwd: "/repo" });
    first.saveProjectPolicy({ projectKey: "p-challenge", accessMode: "workspace-write" });
    first.createLatestProjectModeChallenge({ projectRef: "project:hash", challengeId: "challenge-1", nonce: "nonce-1", projectKey: "p-challenge", threadId: "thr-challenge", chatId: "oc-challenge", ownerOpenId: "ou-owner", baseMode: "workspace-write", expiresAt: 1_000 });
    expect(second.consumeLatestChallengeAndCompareSetPolicy({ projectRef: "project:hash", challengeId: "challenge-1", nonce: "nonce-1", projectKey: "p-challenge", threadId: "thr-challenge", chatId: "oc-challenge", ownerOpenId: "ou-owner", baseMode: "workspace-write", targetMode: "full-access", now: 100 })).toBe(true);
    expect(first.consumeLatestChallengeAndCompareSetPolicy({ projectRef: "project:hash", challengeId: "challenge-1", nonce: "nonce-1", projectKey: "p-challenge", threadId: "thr-challenge", chatId: "oc-challenge", ownerOpenId: "ou-owner", baseMode: "workspace-write", targetMode: "full-access", now: 100 })).toBe(false);
  });

  it("persists the trusted desktop cwd with the chat mapping", () => {
    // Break caught: inbound routing trusting a mutable App Server resume cwd instead of the desktop mapping it is authorized for.
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-cwd", chatId: "oc-cwd", projectKey: "p-cwd", cwd: "/trusted/project" });

    expect(store.findActiveThreadByChatId("oc-cwd")).toEqual({
      threadId: "thr-cwd", chatId: "oc-cwd", projectKey: "p-cwd", cwd: "/trusted/project",
    });
  });

  it("lists only active chat ids for inbound history polling", () => {
    // Break caught: the fallback polls archived/replaced groups or misses a
    // newly active mapping because it has no authoritative store snapshot.
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active", cwd: "/active" });
    store.bindThreadChat({ threadId: "thr-frozen", chatId: "oc-frozen", projectKey: "p-frozen", cwd: "/frozen" });
    store.freezeChatMapping("oc-frozen");
    store.bindThreadChat({ threadId: "thr-inactive", chatId: "oc-inactive", projectKey: "p-inactive", cwd: "/inactive" });
    store.markChatMappingState("oc-inactive", "inactive");

    expect(store.listActiveChatIds()).toEqual(["oc-active"]);
  });

  it("polls the most recently observed active task groups first", () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-old", chatId: "oc-old", projectKey: "p-old", cwd: "/old" });
    store.bindThreadChat({ threadId: "thr-recent", chatId: "oc-recent", projectKey: "p-recent", cwd: "/recent" });
    store.touchThreadObservation("thr-old", Number.MAX_SAFE_INTEGER - 1);

    expect(store.listActiveChatIds()).toEqual(["oc-old", "oc-recent"]);
  });

  it("atomically claims, resets, and binds an exact UI input turn", () => {
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-ui-input-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "sync.sqlite");
    const first = openStore(databasePath);
    const second = openStore(databasePath);
    first.bindThreadChat({ threadId: "thr-ui", chatId: "oc-ui", projectKey: "p-ui", cwd: "/repo" });
    first.enqueueInput({ threadId: "thr-ui", messageId: "om-ui", createdAt: 1, text: "from Feishu", attachments: [] });

    expect(first.claimPendingInputForUi({ threadId: "thr-ui", messageId: "om-ui", ownerToken: "owner-a", now: 2 })?.text).toBe("from Feishu");
    expect(second.claimPendingInputForUi({ threadId: "thr-ui", messageId: "om-ui", ownerToken: "owner-b", now: 3 })).toBeNull();
    expect(first.resetPendingInputFromUi("om-ui", "owner-a")).toBe(true);
    expect(first.claimNextInput("thr-ui")?.messageId).toBe("om-ui");

    first.enqueueInput({ threadId: "thr-ui", messageId: "om-ui-2", createdAt: 4, text: "exact prompt", attachments: [] });
    expect(first.claimPendingInputForUi({ threadId: "thr-ui", messageId: "om-ui-2", ownerToken: "owner-a", now: 5 })).not.toBeNull();
    expect(first.markPendingInputUiIssued("om-ui-2", "owner-a", 6)).toBe(true);
    expect(first.bindUiInputTurn({ threadId: "thr-ui", turnId: "turn-wrong", prompt: "other prompt", now: 7 })).toBeNull();
    expect(first.bindUiInputTurn({ threadId: "thr-ui", turnId: "turn-ui", prompt: "exact prompt", now: 8 })).toMatchObject({ messageId: "om-ui-2" });
    expect(first.findOutboundIntent("feishu-origin:turn-ui")).toMatchObject({
      kind: "feishu-origin",
      state: "completed",
      payload: { messageId: "om-ui-2", delivery: "ui" },
    });
  });

  it("requires the identified message as well as its text when binding queued input", () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-ui", chatId: "oc-ui", projectKey: "/repo", cwd: "/repo" });
    for (const messageId of ["om-a", "om-b"]) {
      store.enqueueInput({ threadId: "thr-ui", messageId, createdAt: 1, text: "identical", attachments: [] });
      store.claimPendingInputForUi({ threadId: "thr-ui", messageId, ownerToken: "owner", now: 2 });
      store.markPendingInputUiIssued(messageId, "owner", 3);
    }
    expect(store.bindUiInputTurn({ threadId: "thr-ui", turnId: "turn-b", prompt: "wrong", messageId: "om-b" })).toBeNull();
    expect(store.bindUiInputTurn({ threadId: "thr-ui", turnId: "turn-b", prompt: "identical", messageId: "om-missing" })).toBeNull();
    expect(store.bindUiInputTurn({ threadId: "thr-ui", turnId: "turn-b", prompt: "identical", messageId: "om-b" })).toMatchObject({ messageId: "om-b" });
    expect(store.bindUiInputTurn({ threadId: "thr-ui", turnId: "turn-b", prompt: "identical", messageId: "om-b" })).toBeNull();
    expect(store.bindUiInputTurn({ threadId: "thr-ui", turnId: "turn-a", prompt: "identical", messageId: "om-a" })).toMatchObject({ messageId: "om-a" });
  });
});
