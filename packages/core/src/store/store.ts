import Database from "better-sqlite3";
import { createHash } from "node:crypto";

import type { AccessMode, ReplyState } from "../contracts.js";
import { createSafePointQueue, type PendingInput, type SafePointQueue } from "../queue.js";
import { migrateSchema } from "./schema.js";

export interface InboundMessageClaim {
  eventId: string;
  messageId: string;
}

export interface ThreadChatBinding {
  threadId: string;
  chatId: string;
  projectKey: string;
  cwd?: string | null;
  expectedName?: string | null;
  botIdentity?: string | null;
}

export type ActiveThreadChatMapping = ThreadChatBinding;

export type ThreadChatMappingState = "active" | "frozen" | "inactive";

export interface ThreadChatMapping {
  threadId: string;
  chatId: string;
  projectKey: string;
  cwd?: string | null;
  expectedName: string | null;
  state: ThreadChatMappingState;
}

export interface ChatProjectAvatar {
  chatId: string;
  projectKey: string;
  imageKey: string;
}

export interface ProjectGroupAvatar {
  projectKey: string;
  imageKey: string;
}

export interface OutboundIntentInput {
  idempotencyKey: string;
  kind: string;
  payload: unknown;
  createdAt?: number;
}

export interface ApprovalIntentInput {
  /** Fixed opaque SHA-256 request identity; never raw generation/request concatenation. */
  requestRef: string;
  /** Exact opaque SHA-256 identity for one App Server approval generation. */
  approvalGenerationRef: string;
  payload: unknown;
  createdAt?: number;
}

export interface ApprovalIntentRecordResult {
  intent: OutboundIntent;
  inserted: boolean;
}

export interface ApprovalIntentCompletionResult {
  intent: OutboundIntent;
  completed: boolean;
}

export interface ApprovalCardDeliveryRecord {
  requestRef: string;
  approvalGenerationRef: string;
  messageId: string;
  cardId: string;
  expiresAt: number;
  state: OutboundIntent["state"];
  result: unknown | null;
}

export interface OutboundIntent {
  idempotencyKey: string;
  kind: string;
  payload: unknown;
  state: "pending" | "completed" | "needs_confirmation";
  result: unknown | null;
  createdAt: number;
  completedAt: number | null;
}

export interface OutboundIntentAttemptClaimInput {
  intent: OutboundIntentInput;
  ownerToken: string;
  now: number;
  leaseExpiresAt: number;
}

export interface OutboundIntentAttemptClaim {
  intent: OutboundIntent;
  acquired: boolean;
  isNew: boolean;
}

export class InboundAliasCollisionError extends Error {
  readonly code = "inbound_alias_collision";
  constructor() {
    super("Inbound event/message aliases belong to different delivery attempts");
    this.name = "InboundAliasCollisionError";
  }
}

export interface InboundFeishuAttemptClaimInput extends OutboundIntentAttemptClaimInput {
  eventId: string;
  messageId: string;
}

export interface OutboundIntentAttemptCompletion {
  intent: OutboundIntent;
  completed: boolean;
}

export interface OutboundIntentAttemptConfirmation {
  intent: OutboundIntent;
  marked: boolean;
}

export interface InboundQueueAttemptInput {
  idempotencyKey: string;
  ownerToken: string;
  payload: unknown;
  input: PendingInput;
  completedAt?: number;
}

export interface UiInputClaimInput {
  threadId: string;
  messageId: string;
  ownerToken: string;
  now: number;
}

export type UiInputQueueClaimInput = Omit<UiInputClaimInput, "messageId">;

export interface UiInputTurnBinding {
  threadId: string;
  messageId: string;
  turnId: string;
  intentKey: string;
}

function uiPromptFingerprint(prompt: string): string {
  return createHash("sha256").update(JSON.stringify(["codex-feishu-ui-prompt-v1", prompt])).digest("hex");
}

export interface InboundTurnAttemptBindingInput {
  idempotencyKey: string;
  ownerToken: string;
  payload: unknown;
  turnId: string;
  originPayload: unknown;
}

export interface FinalizeChatCreationInput {
  idempotencyKey: string;
  expectedUuid: string;
  threadId: string;
  projectKey: string;
  cwd: string;
  expectedName: string;
  chatId: string;
  completedAt?: number;
}

export interface FinalizeChatCreationResult {
  status: "mapped" | "conflict";
  intent: OutboundIntent;
  mapping: ThreadChatMapping | null;
}

export interface ChatMutationClaimInput {
  chatId: string;
  ownerToken: string;
  kind: "rename" | "freeze";
  now: number;
  leaseExpiresAt: number;
}

export type ChatRenameOperationState = "running" | "completed" | "failed" | "cancelled" | "ambiguous";
export type ChatRenameOperationPhase = "prepared" | "issued";

export interface ChatRenameOperation {
  chatId: string;
  generation: number;
  ownerToken: string;
  recoveryOwnerToken: string | null;
  expectedName: string;
  state: ChatRenameOperationState;
  phase: ChatRenameOperationPhase;
  leaseExpiresAt: number;
  completedAt: number | null;
}

export interface ChatRenameOperationClaimInput {
  chatId: string;
  ownerToken: string;
  expectedName: string;
  now: number;
  leaseExpiresAt: number;
}

export interface ChatRenameRecoveryClaimInput {
  chatId: string;
  generation: number;
  ownerToken: string;
  now: number;
  leaseExpiresAt: number;
}

export interface ChatRenameOperationSettlementInput {
  chatId: string;
  generation: number;
  ownerToken: string;
  state: Exclude<ChatRenameOperationState, "running">;
  completedAt: number;
}

export interface ProjectPolicyInput {
  projectKey: string;
  accessMode: AccessMode;
  updatedAt?: number;
}

export interface ProjectPolicy {
  projectKey: string;
  accessMode: AccessMode;
  updatedAt: number;
}

export interface ThreadModelPreferenceInput {
  threadId: string;
  model: string;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  processDisplayMode?: ProcessDisplayMode;
  inputMode?: "queue" | "steer";
  updatedAt?: number;
}

export interface ThreadModelPreference {
  threadId: string;
  model: string;
  reasoningEffort: string | null;
  serviceTier: string | null;
  processDisplayMode: ProcessDisplayMode;
  inputMode: "queue" | "steer";
  updatedAt: number;
}

export type ProcessDisplayMode = "off" | "compact" | "detailed";

export interface ApprovalRuleInput {
  /** Opaque SHA-256 project reference; raw project keys/cwds are never stored here. */
  projectRef: string;
  /** SHA-256 canonical operation fingerprint; never raw command/path text. */
  fingerprint: string;
  decision: string;
  /** Generated approval notification method which established this exact rule. */
  protocolMethod: string;
  /** Response decision family; currently only the non-amendment once family is persisted. */
  decisionFamily: string;
  createdAt?: number;
}

export interface ApprovalRule {
  projectRef: string;
  fingerprint: string;
  decision: string;
  protocolMethod: string;
  decisionFamily: string;
  createdAt: number;
}

export interface ExactApprovalResponseClaimInput {
  requestRef: string;
  approvalGenerationRef: string;
  ownerToken: string;
  projectKey: string;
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
  | {
      committed: false;
      reason: "revoked" | "expired" | "mapping_changed" | "snapshot_changed" | "lost_owner" | "wrong_state";
    };

export interface ProjectModeChallengeInput {
  projectRef: string;
  challengeId: string;
  nonce: string;
  projectKey: string;
  threadId: string;
  chatId: string;
  ownerOpenId: string;
  baseMode: AccessMode;
  expiresAt: number;
}

export interface ConsumeProjectModeChallengeInput extends ProjectModeChallengeInput {
  targetMode: "full-access";
  now: number;
}

export interface AuditEventInput {
  kind: string;
  projectKey?: string | null;
  threadId?: string | null;
  chatId?: string | null;
  details?: unknown;
  createdAt?: number;
}

export interface AuditEvent {
  id: number;
  kind: string;
  projectKey: string | null;
  threadId: string | null;
  chatId: string | null;
  details: unknown;
  createdAt: number;
}

export interface StopHookDeliveryInput {
  idempotencyKey: string;
  threadId: string;
  allowContinuation: boolean;
  createdAt?: number;
}

export interface StopHookDeliveryResult {
  isNew: boolean;
  continuationPrompt: string | null;
}

export interface ReplyCardDelivery {
  turnId: string;
  chunkIndex: number;
  cardId: string;
  messageId: string;
}

export interface PersistedReplyCardDelivery extends ReplyCardDelivery {
  streamState: ReplyState;
}

interface StopHookDeliveryRow {
  continuation_prompt: string | null;
}

export interface IpcEndpointLease {
  ownerToken: string;
  socketPath: string;
}

export interface IpcEndpointLeaseClaim extends IpcEndpointLease {
  name: string;
  expectedOwnerToken: string | null;
}

interface IpcEndpointLeaseRow {
  owner_token: string;
  socket_path: string;
}

interface OutboundIntentRow {
  idempotency_key: string;
  kind: string;
  payload_json: string;
  state: "pending" | "completed" | "needs_confirmation";
  result_json: string | null;
  created_at: number;
  completed_at: number | null;
}

interface OutboundIntentLeaseRow {
  owner_token: string;
  lease_expires_at: number;
}

interface ChatMutationLeaseRow {
  owner_token: string;
  kind: "rename" | "freeze";
  lease_expires_at: number;
}

interface ChatRenameOperationRow {
  chat_id: string;
  generation: number;
  owner_token: string;
  recovery_owner_token: string | null;
  expected_name: string;
  state: ChatRenameOperationState;
  phase: ChatRenameOperationPhase;
  lease_expires_at: number;
  completed_at: number | null;
}

type ExactApprovalRuleCommitState =
  | "responding"
  | "response_written"
  | "committed"
  | "revoked"
  | "needs_confirmation"
  | "completed_without_rule";

interface ExactApprovalRuleCommitRow {
  request_ref: string;
  approval_generation_ref: string;
  owner_token: string;
  project_ref: string;
  thread_id: string;
  chat_id: string;
  operation_fingerprint: string;
  mapping_cwd_fingerprint: string;
  protocol_method: string;
  decision_family: "once";
  expires_at: number;
  state: ExactApprovalRuleCommitState;
  intent_kind: string;
  intent_generation_ref: string | null;
  intent_state: OutboundIntent["state"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function outboundIntentFromRow(row: OutboundIntentRow): OutboundIntent {
  return {
    idempotencyKey: row.idempotency_key,
    kind: row.kind,
    payload: JSON.parse(row.payload_json) as unknown,
    state: row.state,
    result: row.result_json === null ? null : (JSON.parse(row.result_json) as unknown),
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function assertApprovalReference(label: string, value: string, prefix: string): void {
  if (!new RegExp(`^${prefix}[a-f0-9]{64}$`, "u").test(value)) {
    throw new TypeError(`${label} must be an opaque SHA-256 reference`);
  }
}

function chatRenameOperationFromRow(row: ChatRenameOperationRow): ChatRenameOperation {
  return {
    chatId: row.chat_id,
    generation: row.generation,
    ownerToken: row.owner_token,
    recoveryOwnerToken: row.recovery_owner_token,
    expectedName: row.expected_name,
    state: row.state,
    phase: row.phase,
    leaseExpiresAt: row.lease_expires_at,
    completedAt: row.completed_at,
  };
}

export class SyncStore {
  readonly #db: Database.Database;
  readonly #queue: SafePointQueue;
  #closed = false;

  private constructor(db: Database.Database) {
    this.#db = db;
    this.#queue = createSafePointQueue(db);
  }

  static open(path: string): SyncStore {
    const db = new Database(path);
    try {
      db.pragma("foreign_keys = ON");
      if (path !== ":memory:") {
        db.pragma("journal_mode = WAL");
      }
      migrateSchema(db);
      return new SyncStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    if (!this.#closed) {
      this.#db.close();
      this.#closed = true;
    }
  }

  checkpointWal(): void {
    if (this.#closed) throw new Error("SyncStore is closed");
    this.#db.pragma("wal_checkpoint(TRUNCATE)");
  }

  async backupTo(destination: string): Promise<void> {
    if (this.#closed) throw new Error("SyncStore is closed");
    await this.#db.backup(destination);
  }

  claimInboundMessage(input: InboundMessageClaim): boolean {
    const claim = this.#db.transaction((claimInput: InboundMessageClaim) => {
      const result = this.#db
        .prepare<[string, string, number]>(`
          INSERT OR IGNORE INTO messages (
            event_id, message_id, direction, status, created_at
          ) VALUES (?, ?, 'inbound', 'claimed', ?)
        `)
        .run(claimInput.eventId, claimInput.messageId, Date.now());
      return result.changes === 1;
    });
    return claim(input);
  }

  recordDesktopMirrorMessage(messageId: string, createdAt = Date.now()): void {
    if (messageId.length === 0) throw new Error("Desktop mirror message ID must not be empty");
    this.#db
      .prepare<[string, number]>(`
        INSERT OR IGNORE INTO desktop_mirror_messages (message_id, created_at)
        VALUES (?, ?)
      `)
      .run(messageId, createdAt);
  }

  isDesktopMirrorMessage(messageId: string): boolean {
    return this.#db
      .prepare<[string], { found: number }>(`
        SELECT 1 AS found
        FROM desktop_mirror_messages
        WHERE message_id = ?
      `)
      .get(messageId) !== undefined;
  }

  bindThreadChat(input: ThreadChatBinding): void {
    const bind = this.#db.transaction((binding: ThreadChatBinding) => {
      this.#db
        .prepare<[string, string, string | null, number]>(`
          INSERT INTO threads (thread_id, project_key, cwd, last_observed_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET
            project_key = excluded.project_key,
            cwd = COALESCE(excluded.cwd, threads.cwd),
            last_observed_at = excluded.last_observed_at
        `)
        .run(binding.threadId, binding.projectKey, binding.cwd ?? null, Date.now());

      this.#db
        .prepare<[string, string, string | null, string | null]>(`
          INSERT INTO chats (chat_id, thread_id, expected_name, bot_identity, state)
          VALUES (?, ?, ?, ?, 'active')
          ON CONFLICT(chat_id, thread_id) DO UPDATE SET
            expected_name = COALESCE(excluded.expected_name, chats.expected_name),
            bot_identity = COALESCE(excluded.bot_identity, chats.bot_identity),
            state = excluded.state
        `)
        .run(binding.chatId, binding.threadId, binding.expectedName ?? null, binding.botIdentity ?? null);
    });
    bind(input);
  }

  findActiveThreadByChatId(chatId: string): ActiveThreadChatMapping | null {
    const row = this.#db
      .prepare<[string], { thread_id: string; chat_id: string; project_key: string; cwd: string | null }>(`
        SELECT chats.thread_id, chats.chat_id, threads.project_key, threads.cwd
        FROM chats
        INNER JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.chat_id = ? AND chats.state = 'active'
      `)
      .get(chatId);
    return row === undefined
      ? null
      : { threadId: row.thread_id, chatId: row.chat_id, projectKey: row.project_key, ...(row.cwd === null ? {} : { cwd: row.cwd }) };
  }

  listActiveChatIds(): string[] {
    return this.#db
      .prepare<[], { chat_id: string }>(`
        SELECT chats.chat_id
        FROM chats
        INNER JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.state = 'active'
        ORDER BY threads.last_observed_at DESC, chats.id DESC
      `)
      .all()
      .map((row) => row.chat_id);
  }

  listActiveChatActivity(): ReadonlyMap<string, number> {
    const rows = this.#db.prepare<[], { chat_id: string; last_observed_at: number }>(`
      SELECT chats.chat_id, threads.last_observed_at FROM chats
      INNER JOIN threads ON threads.thread_id = chats.thread_id
      WHERE chats.state = 'active'
    `).all();
    return new Map(rows.map((row) => [row.chat_id, row.last_observed_at]));
  }

  listActiveThreadChatMappings(): ThreadChatMapping[] {
    return this.#db
      .prepare<
        [],
        {
          thread_id: string;
          chat_id: string;
          project_key: string;
          cwd: string | null;
          expected_name: string | null;
          state: ThreadChatMappingState;
        }
      >(`
        SELECT chats.thread_id, chats.chat_id, threads.project_key, threads.cwd, chats.expected_name, chats.state
        FROM chats
        INNER JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.state = 'active'
        ORDER BY threads.last_observed_at DESC, chats.id DESC
      `)
      .all()
      .map((row) => ({
        threadId: row.thread_id,
        chatId: row.chat_id,
        projectKey: row.project_key,
        ...(row.cwd === null ? {} : { cwd: row.cwd }),
        expectedName: row.expected_name,
        state: row.state,
      }));
  }

  touchThreadObservation(threadId: string, observedAt = Date.now()): boolean {
    if (threadId.length === 0) throw new TypeError("threadId must not be empty");
    return this.#db.prepare<[number, string]>(`
      UPDATE threads
      SET last_observed_at = MAX(last_observed_at, ?)
      WHERE thread_id = ?
    `).run(observedAt, threadId).changes === 1;
  }

  deactivateActiveChatMappings(): string[] {
    const deactivate = this.#db.transaction(() => {
      const chatIds = this.#db
        .prepare<[], { chat_id: string }>("SELECT chat_id FROM chats WHERE state = 'active' ORDER BY id")
        .all()
        .map((row) => row.chat_id);
      this.#db.prepare("UPDATE chats SET state = 'inactive' WHERE state = 'active'").run();
      return chatIds;
    });
    return deactivate.immediate();
  }

  reactivateChatMappings(chatIds: string[]): void {
    const reactivate = this.#db.transaction((ids: string[]) => {
      const statement = this.#db.prepare<[string]>("UPDATE chats SET state = 'active' WHERE chat_id = ? AND state = 'inactive'");
      for (const chatId of ids) statement.run(chatId);
    });
    reactivate.immediate(chatIds);
  }

  findThreadChatMapping(threadId: string): ThreadChatMapping | null {
    const row = this.#db
      .prepare<
        [string],
        {
          thread_id: string;
          chat_id: string;
          project_key: string;
          cwd: string | null;
          expected_name: string | null;
          state: ThreadChatMappingState;
        }
      >(`
        SELECT chats.thread_id, chats.chat_id, threads.project_key, threads.cwd, chats.expected_name, chats.state
        FROM chats
        INNER JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.thread_id = ?
        ORDER BY chats.id DESC
        LIMIT 1
      `)
      .get(threadId);
    return row === undefined
      ? null
      : {
          threadId: row.thread_id,
          chatId: row.chat_id,
          projectKey: row.project_key,
          ...(row.cwd === null ? {} : { cwd: row.cwd }),
          expectedName: row.expected_name,
          state: row.state,
        };
  }

  findChatMappingByChatId(chatId: string): ThreadChatMapping | null {
    const row = this.#db
      .prepare<
        [string],
        {
          thread_id: string;
          chat_id: string;
          project_key: string;
          cwd: string | null;
          expected_name: string | null;
          state: ThreadChatMappingState;
        }
      >(`
        SELECT chats.thread_id, chats.chat_id, threads.project_key, threads.cwd, chats.expected_name, chats.state
        FROM chats
        INNER JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.chat_id = ?
        ORDER BY chats.id DESC
        LIMIT 1
      `)
      .get(chatId);
    return row === undefined
      ? null
      : {
          threadId: row.thread_id,
          chatId: row.chat_id,
          projectKey: row.project_key,
          ...(row.cwd === null ? {} : { cwd: row.cwd }),
          expectedName: row.expected_name,
          state: row.state,
        };
  }

  markChatMappingState(chatId: string, state: ThreadChatMappingState): ThreadChatMapping | null {
    this.#db
      .prepare<[ThreadChatMappingState, string]>("UPDATE chats SET state = ? WHERE chat_id = ? AND state = 'active'")
      .run(state, chatId);
    const row = this.#db
      .prepare<
        [string],
        {
          thread_id: string;
          chat_id: string;
          project_key: string;
          cwd: string | null;
          expected_name: string | null;
          state: ThreadChatMappingState;
        }
      >(`
        SELECT chats.thread_id, chats.chat_id, threads.project_key, threads.cwd, chats.expected_name, chats.state
        FROM chats
        INNER JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.chat_id = ?
        ORDER BY chats.id DESC
        LIMIT 1
      `)
      .get(chatId);
    return row === undefined
      ? null
      : {
          threadId: row.thread_id,
          chatId: row.chat_id,
          projectKey: row.project_key,
          ...(row.cwd === null ? {} : { cwd: row.cwd }),
          expectedName: row.expected_name,
          state: row.state,
        };
  }

  freezeChatMapping(chatId: string): ThreadChatMapping | null {
    this.#db
      .prepare<[string]>(`
        UPDATE chats
        SET state = 'frozen'
        WHERE id = (
          SELECT id FROM chats
          WHERE chat_id = ? AND state IN ('active', 'inactive')
          ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, id DESC
          LIMIT 1
        )
      `)
      .run(chatId);
    return this.findChatMappingByChatId(chatId);
  }

  claimChatMutation(input: ChatMutationClaimInput): boolean {
    const claim = this.#db.transaction((claimInput: ChatMutationClaimInput) => {
      const mapping = this.findChatMappingByChatId(claimInput.chatId);
      if (mapping === null || mapping.state === "frozen" || (claimInput.kind === "rename" && mapping.state !== "active")) {
        return false;
      }
      const renameOperation = this.findChatRenameOperation(claimInput.chatId);
      if (
        claimInput.kind === "freeze" &&
        renameOperation !== null &&
        (renameOperation.state === "running" || renameOperation.state === "ambiguous")
      ) {
        return false;
      }
      const existing = this.#db
        .prepare<[string], ChatMutationLeaseRow>(`
          SELECT owner_token, kind, lease_expires_at
          FROM chat_mutation_leases
          WHERE chat_id = ?
        `)
        .get(claimInput.chatId);
      if (
        existing !== undefined &&
        (existing.owner_token !== claimInput.ownerToken || existing.kind !== claimInput.kind) &&
        existing.lease_expires_at > claimInput.now
      ) {
        return false;
      }
      this.#db
        .prepare<[string, string, "rename" | "freeze", number]>(`
          INSERT INTO chat_mutation_leases (chat_id, owner_token, kind, lease_expires_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(chat_id) DO UPDATE SET
            owner_token = excluded.owner_token,
            kind = excluded.kind,
            lease_expires_at = excluded.lease_expires_at
        `)
        .run(claimInput.chatId, claimInput.ownerToken, claimInput.kind, claimInput.leaseExpiresAt);
      return true;
    });
    return claim.immediate(input);
  }

  findChatRenameOperation(chatId: string): ChatRenameOperation | null {
    const row = this.#db
      .prepare<[string], ChatRenameOperationRow>(`
        SELECT chat_id, generation, owner_token, recovery_owner_token, expected_name,
               state, phase, lease_expires_at, completed_at
        FROM chat_rename_operations
        WHERE chat_id = ?
      `)
      .get(chatId);
    return row === undefined ? null : chatRenameOperationFromRow(row);
  }

  claimChatRenameOperation(input: ChatRenameOperationClaimInput): ChatRenameOperation | null {
    const claim = this.#db.transaction((claimInput: ChatRenameOperationClaimInput) => {
      const mapping = this.findChatMappingByChatId(claimInput.chatId);
      if (mapping === null || mapping.state !== "active") return null;

      const existingOperation = this.findChatRenameOperation(claimInput.chatId);
      if (
        existingOperation !== null &&
        (existingOperation.state === "running" || existingOperation.state === "ambiguous")
      ) {
        return null;
      }
      const existingLease = this.#db
        .prepare<[string], ChatMutationLeaseRow>(`
          SELECT owner_token, kind, lease_expires_at
          FROM chat_mutation_leases
          WHERE chat_id = ?
        `)
        .get(claimInput.chatId);
      if (
        existingLease !== undefined &&
        (existingLease.owner_token !== claimInput.ownerToken || existingLease.kind !== "rename") &&
        existingLease.lease_expires_at > claimInput.now
      ) {
        return null;
      }

      const generation = (existingOperation?.generation ?? 0) + 1;
      this.#db
        .prepare<[string, number, string, string, number]>(`
          INSERT INTO chat_rename_operations (
            chat_id, generation, owner_token, expected_name, state, phase, lease_expires_at
          ) VALUES (?, ?, ?, ?, 'running', 'prepared', ?)
          ON CONFLICT(chat_id) DO UPDATE SET
            generation = excluded.generation,
            owner_token = excluded.owner_token,
            recovery_owner_token = NULL,
            expected_name = excluded.expected_name,
            state = 'running',
            phase = 'prepared',
            lease_expires_at = excluded.lease_expires_at,
            completed_at = NULL
        `)
        .run(
          claimInput.chatId,
          generation,
          claimInput.ownerToken,
          claimInput.expectedName,
          claimInput.leaseExpiresAt,
        );
      this.#db
        .prepare<[string, string, number]>(`
          INSERT INTO chat_mutation_leases (chat_id, owner_token, kind, lease_expires_at)
          VALUES (?, ?, 'rename', ?)
          ON CONFLICT(chat_id) DO UPDATE SET
            owner_token = excluded.owner_token,
            kind = excluded.kind,
            lease_expires_at = excluded.lease_expires_at
        `)
        .run(claimInput.chatId, claimInput.ownerToken, claimInput.leaseExpiresAt);
      return this.findChatRenameOperation(claimInput.chatId);
    });
    return claim.immediate(input);
  }

  renewChatRenameOperation(chatId: string, generation: number, ownerToken: string, leaseExpiresAt: number): boolean {
    const renew = this.#db.transaction(() => {
      const updated = this.#db
        .prepare<[number, string, number, string]>(`
          UPDATE chat_rename_operations
          SET lease_expires_at = ?
          WHERE chat_id = ? AND generation = ? AND owner_token = ?
            AND state = 'running' AND recovery_owner_token IS NULL
        `)
        .run(leaseExpiresAt, chatId, generation, ownerToken);
      if (updated.changes !== 1) return false;
      this.#db
        .prepare<[number, string, string]>(`
          UPDATE chat_mutation_leases
          SET lease_expires_at = ?
          WHERE chat_id = ? AND owner_token = ? AND kind = 'rename'
        `)
        .run(leaseExpiresAt, chatId, ownerToken);
      return true;
    });
    return renew.immediate();
  }

  markChatRenameOperationIssued(chatId: string, generation: number, ownerToken: string): boolean {
    return (
      this.#db
        .prepare<[string, number, string]>(`
          UPDATE chat_rename_operations
          SET phase = 'issued'
          WHERE chat_id = ? AND generation = ? AND owner_token = ?
            AND state = 'running' AND phase = 'prepared' AND recovery_owner_token IS NULL
            AND EXISTS (
              SELECT 1 FROM chats
              WHERE chats.chat_id = chat_rename_operations.chat_id AND chats.state = 'active'
            )
        `)
        .run(chatId, generation, ownerToken).changes === 1
    );
  }

  claimChatRenameRecovery(input: ChatRenameRecoveryClaimInput): ChatRenameOperation | null {
    const claim = this.#db.transaction((claimInput: ChatRenameRecoveryClaimInput) => {
      const operation = this.findChatRenameOperation(claimInput.chatId);
      if (
        operation === null ||
        operation.generation !== claimInput.generation ||
        (operation.state !== "running" && operation.state !== "ambiguous") ||
        (operation.state === "running" && operation.leaseExpiresAt > claimInput.now)
      ) {
        return null;
      }
      const updated = this.#db
        .prepare<[string, number, string, number]>(`
          UPDATE chat_rename_operations
          SET recovery_owner_token = ?, lease_expires_at = ?
          WHERE chat_id = ? AND generation = ? AND state IN ('running', 'ambiguous')
        `)
        .run(claimInput.ownerToken, claimInput.leaseExpiresAt, claimInput.chatId, claimInput.generation);
      if (updated.changes !== 1) return null;
      this.#db
        .prepare<[string, string, number]>(`
          INSERT INTO chat_mutation_leases (chat_id, owner_token, kind, lease_expires_at)
          VALUES (?, ?, 'rename', ?)
          ON CONFLICT(chat_id) DO UPDATE SET
            owner_token = excluded.owner_token,
            kind = excluded.kind,
            lease_expires_at = excluded.lease_expires_at
        `)
        .run(claimInput.chatId, claimInput.ownerToken, claimInput.leaseExpiresAt);
      return this.findChatRenameOperation(claimInput.chatId);
    });
    return claim.immediate(input);
  }

  settleChatRenameOperation(input: ChatRenameOperationSettlementInput): boolean {
    const settle = this.#db.transaction((settlement: ChatRenameOperationSettlementInput) => {
      const operation = this.findChatRenameOperation(settlement.chatId);
      if (
        operation === null ||
        operation.generation !== settlement.generation ||
        (operation.state !== "running" && operation.state !== "ambiguous")
      ) {
        return false;
      }
      const originalOwnerCanSettle =
        operation.ownerToken === settlement.ownerToken &&
        (operation.recoveryOwnerToken === null || operation.phase === "issued");
      const recoveryOwnerCanSettle = operation.recoveryOwnerToken === settlement.ownerToken;
      if (!originalOwnerCanSettle && !recoveryOwnerCanSettle) return false;
      if (
        (settlement.state === "cancelled" && operation.phase !== "prepared") ||
        (settlement.state === "ambiguous" && operation.phase !== "issued")
      ) {
        return false;
      }
      const updated = this.#db
        .prepare<[ChatRenameOperationState, number, string, number]>(`
          UPDATE chat_rename_operations
          SET state = ?, completed_at = ?
          WHERE chat_id = ? AND generation = ? AND state IN ('running', 'ambiguous')
        `)
        .run(settlement.state, settlement.completedAt, settlement.chatId, settlement.generation);
      if (updated.changes !== 1) return false;
      this.#db.prepare<[string]>("DELETE FROM chat_mutation_leases WHERE chat_id = ? AND kind = 'rename'").run(
        settlement.chatId,
      );
      return true;
    });
    return settle.immediate(input);
  }

  renewChatMutation(chatId: string, ownerToken: string, leaseExpiresAt: number): boolean {
    return (
      this.#db
        .prepare<[number, string, string]>(`
          UPDATE chat_mutation_leases
          SET lease_expires_at = ?
          WHERE chat_id = ? AND owner_token = ?
        `)
        .run(leaseExpiresAt, chatId, ownerToken).changes === 1
    );
  }

  releaseChatMutation(chatId: string, ownerToken: string): boolean {
    return (
      this.#db
        .prepare<[string, string]>(`
          DELETE FROM chat_mutation_leases
          WHERE chat_id = ? AND owner_token = ?
        `)
        .run(chatId, ownerToken).changes === 1
    );
  }

  freezeChatMappingWithMutation(chatId: string, ownerToken: string): ThreadChatMapping | null {
    const freeze = this.#db.transaction(() => {
      const lease = this.#db
        .prepare<[string, string], ChatMutationLeaseRow>(`
          SELECT owner_token, kind, lease_expires_at
          FROM chat_mutation_leases
          WHERE chat_id = ? AND owner_token = ? AND kind = 'freeze'
        `)
        .get(chatId, ownerToken);
      if (lease === undefined) return null;
      this.#db
        .prepare<[string]>(`
          UPDATE chats
          SET state = 'frozen'
          WHERE id = (
            SELECT id FROM chats
            WHERE chat_id = ? AND state IN ('active', 'inactive')
            ORDER BY id DESC
            LIMIT 1
          )
        `)
        .run(chatId);
      this.#db.prepare<[string, string]>("DELETE FROM chat_mutation_leases WHERE chat_id = ? AND owner_token = ?").run(
        chatId,
        ownerToken,
      );
      return this.findChatMappingByChatId(chatId);
    });
    return freeze.immediate();
  }

  updateChatExpectedName(chatId: string, expectedName: string): boolean {
    return (
      this.#db
        .prepare<[string, string]>(`
          UPDATE chats
          SET expected_name = ?
          WHERE chat_id = ? AND state = 'active'
        `)
        .run(expectedName, chatId).changes === 1
    );
  }

  findChatProjectAvatar(chatId: string): ChatProjectAvatar | null {
    const row = this.#db
      .prepare<[string], { chat_id: string; project_key: string; image_key: string }>(`
        SELECT chat_id, project_key, image_key
        FROM chat_project_avatars
        WHERE chat_id = ?
      `)
      .get(chatId);
    return row === undefined
      ? null
      : { chatId: row.chat_id, projectKey: row.project_key, imageKey: row.image_key };
  }

  findProjectGroupAvatar(projectKey: string): ProjectGroupAvatar | null {
    const row = this.#db
      .prepare<[string], { project_key: string; image_key: string }>(`
        SELECT project_key, image_key
        FROM project_group_avatars
        WHERE project_key = ?
      `)
      .get(projectKey);
    return row === undefined ? null : { projectKey: row.project_key, imageKey: row.image_key };
  }

  setProjectGroupAvatar(input: ProjectGroupAvatar): void {
    this.#db
      .prepare<[string, string]>(`
        INSERT INTO project_group_avatars (project_key, image_key)
        VALUES (?, ?)
        ON CONFLICT(project_key) DO UPDATE SET image_key = excluded.image_key
      `)
      .run(input.projectKey, input.imageKey);
  }

  setChatProjectAvatar(input: ChatProjectAvatar): void {
    const persist = this.#db.transaction((avatar: ChatProjectAvatar) => {
      this.setProjectGroupAvatar({ projectKey: avatar.projectKey, imageKey: avatar.imageKey });
      this.#db.prepare<[string, string, string]>(`
        INSERT INTO chat_project_avatars (chat_id, project_key, image_key)
        VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET
          project_key = excluded.project_key,
          image_key = excluded.image_key
      `).run(avatar.chatId, avatar.projectKey, avatar.imageKey);
    });
    persist.immediate(input);
  }

  recordOutboundIntent(input: OutboundIntentInput): OutboundIntent {
    const find = this.#db.prepare<[string], OutboundIntentRow>(`
      SELECT idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
      FROM outbound_intents
      WHERE idempotency_key = ?
    `);
    const create = this.#db.transaction((intentInput: OutboundIntentInput) => {
      const existing = find.get(intentInput.idempotencyKey);
      if (existing !== undefined) {
        return existing;
      }
      this.#db
        .prepare<[string, string, string, number]>(`
          INSERT INTO outbound_intents (
            idempotency_key, kind, payload_json, state, created_at
          ) VALUES (?, ?, ?, 'pending', ?)
        `)
        .run(
          intentInput.idempotencyKey,
          intentInput.kind,
          JSON.stringify(intentInput.payload),
          intentInput.createdAt ?? Date.now(),
        );
      const inserted = find.get(intentInput.idempotencyKey);
      if (inserted === undefined) {
        throw new Error("Failed to persist outbound intent");
      }
      return inserted;
    });
    return outboundIntentFromRow(create(input));
  }

  recordApprovalIntent(input: ApprovalIntentInput): ApprovalIntentRecordResult {
    assertApprovalReference("requestRef", input.requestRef, "approval-request:");
    assertApprovalReference("approvalGenerationRef", input.approvalGenerationRef, "approval-generation:");
    const record = this.#db.transaction((value: ApprovalIntentInput) => {
      const existingMetadata = this.#db.prepare<[string], { kind: string; approval_generation_ref: string | null }>(`
        SELECT kind, approval_generation_ref
        FROM outbound_intents
        WHERE idempotency_key = ?
      `).get(value.requestRef);
      if (existingMetadata !== undefined) {
        if (existingMetadata.kind !== "feishu-approval" || existingMetadata.approval_generation_ref !== value.approvalGenerationRef) {
          throw new Error("Approval request reference belongs to a different generation or intent kind");
        }
        const existing = this.findApprovalIntent(value.requestRef, value.approvalGenerationRef);
        if (existing === null) throw new Error("Failed to read persisted approval intent");
        return { intent: existing, inserted: false };
      }
      this.#db.prepare<[string, string, number, string]>(`
        INSERT INTO outbound_intents (
          idempotency_key, kind, payload_json, state, created_at, approval_generation_ref
        ) VALUES (?, 'feishu-approval', ?, 'pending', ?, ?)
      `).run(value.requestRef, JSON.stringify(value.payload), value.createdAt ?? Date.now(), value.approvalGenerationRef);
      const inserted = this.findApprovalIntent(value.requestRef, value.approvalGenerationRef);
      if (inserted === null) throw new Error("Failed to persist approval intent");
      return { intent: inserted, inserted: true };
    });
    return record.immediate(input);
  }

  findOutboundIntent(idempotencyKey: string): OutboundIntent | null {
    const row = this.#db
      .prepare<[string], OutboundIntentRow>(`
        SELECT idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
        FROM outbound_intents
        WHERE idempotency_key = ?
      `)
      .get(idempotencyKey);
    return row === undefined ? null : outboundIntentFromRow(row);
  }

  findApprovalIntent(requestRef: string, approvalGenerationRef: string): OutboundIntent | null {
    const row = this.#db.prepare<[string, string], OutboundIntentRow>(`
      SELECT idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
      FROM outbound_intents
      WHERE idempotency_key = ? AND kind = 'feishu-approval' AND approval_generation_ref = ?
    `).get(requestRef, approvalGenerationRef);
    return row === undefined ? null : outboundIntentFromRow(row);
  }

  findPendingApprovalIntents(approvalGenerationRef: string): OutboundIntent[] {
    return this.#db.prepare<[string], OutboundIntentRow>(`
      SELECT idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
      FROM outbound_intents
      WHERE kind = 'feishu-approval' AND approval_generation_ref = ? AND state = 'pending'
      ORDER BY created_at ASC, idempotency_key COLLATE BINARY ASC
    `).all(approvalGenerationRef).map(outboundIntentFromRow);
  }

  releaseUnsentApprovalIntent(requestRef: string, approvalGenerationRef: string): boolean {
    assertApprovalReference("requestRef", requestRef, "approval-request:");
    assertApprovalReference("approvalGenerationRef", approvalGenerationRef, "approval-generation:");
    const release = this.#db.transaction(() => {
      const changed = this.#db.prepare<[string, string]>(`
        DELETE FROM outbound_intents
        WHERE idempotency_key = ? AND kind = 'feishu-approval'
          AND approval_generation_ref = ? AND state = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM approval_rule_commits
            WHERE approval_rule_commits.request_ref = outbound_intents.idempotency_key
          )
      `).run(requestRef, approvalGenerationRef).changes;
      return changed === 1;
    });
    return release.immediate();
  }

  recordApprovalCardDelivery(requestRef: string, approvalGenerationRef: string, messageId: string, cardId: string): boolean {
    assertApprovalReference("requestRef", requestRef, "approval-request:");
    assertApprovalReference("approvalGenerationRef", approvalGenerationRef, "approval-generation:");
    if (messageId.length === 0) throw new TypeError("messageId must not be empty");
    if (cardId.length === 0) throw new TypeError("cardId must not be empty");
    const record = this.#db.transaction(() => this.#db.prepare<[string, string, string, string]>(`
      UPDATE outbound_intents
      SET payload_json = json_set(payload_json, '$.cardMessageId', ?, '$.cardId', ?, '$.cardTerminalUpdated', 0)
      WHERE idempotency_key = ? AND kind = 'feishu-approval' AND approval_generation_ref = ?
    `).run(messageId, cardId, requestRef, approvalGenerationRef).changes === 1);
    return record.immediate();
  }

  listUnterminalizedApprovalCardDeliveries(): ApprovalCardDeliveryRecord[] {
    const rows = this.#db.prepare<[], {
      idempotency_key: string;
      approval_generation_ref: string;
      payload_json: string;
      state: OutboundIntent["state"];
      result_json: string | null;
    }>(`
      SELECT idempotency_key, approval_generation_ref, payload_json, state, result_json
      FROM outbound_intents
      WHERE kind = 'feishu-approval'
        AND approval_generation_ref IS NOT NULL
        AND json_type(payload_json, '$.cardMessageId') = 'text'
        AND json_type(payload_json, '$.cardId') = 'text'
        AND COALESCE(json_extract(payload_json, '$.cardTerminalUpdated'), 0) <> 1
      ORDER BY created_at ASC, idempotency_key COLLATE BINARY ASC
    `).all();
    return rows.flatMap((row) => {
      const payload = JSON.parse(row.payload_json) as { cardMessageId?: unknown; cardId?: unknown; expiresAt?: unknown };
      if (typeof payload.cardMessageId !== "string" || typeof payload.cardId !== "string" || typeof payload.expiresAt !== "number") return [];
      return [{
        requestRef: row.idempotency_key,
        approvalGenerationRef: row.approval_generation_ref,
        messageId: payload.cardMessageId,
        cardId: payload.cardId,
        expiresAt: payload.expiresAt,
        state: row.state,
        result: row.result_json === null ? null : JSON.parse(row.result_json),
      }];
    });
  }

  markApprovalCardTerminalUpdated(requestRef: string, approvalGenerationRef: string): boolean {
    assertApprovalReference("requestRef", requestRef, "approval-request:");
    assertApprovalReference("approvalGenerationRef", approvalGenerationRef, "approval-generation:");
    const mark = this.#db.transaction(() => this.#db.prepare<[string, string]>(`
      UPDATE outbound_intents
      SET payload_json = json_set(payload_json, '$.cardTerminalUpdated', 1)
      WHERE idempotency_key = ? AND kind = 'feishu-approval' AND approval_generation_ref = ?
        AND json_type(payload_json, '$.cardMessageId') = 'text'
    `).run(requestRef, approvalGenerationRef).changes === 1);
    return mark.immediate();
  }

  markApprovalTurnCompleted(chatId: string, turnId: string): number {
    if (chatId.length === 0) throw new TypeError("chatId must not be empty");
    if (turnId.length === 0) throw new TypeError("turnId must not be empty");
    const mark = this.#db.transaction(() => this.#db.prepare<[string, string]>(`
      UPDATE outbound_intents
      SET payload_json = json_set(payload_json, '$.turnCompleted', 1, '$.cardTurnCompletedUpdated', 0)
      WHERE kind = 'feishu-approval' AND state = 'completed'
        AND json_extract(payload_json, '$.chatId') = ?
        AND json_extract(payload_json, '$.turnId') = ?
        AND json_type(payload_json, '$.cardMessageId') = 'text'
        AND json_type(payload_json, '$.cardId') = 'text'
        AND COALESCE(json_extract(result_json, '$.decision'), '') NOT IN ('deny', 'cancel', 'server_resolved')
        AND COALESCE(json_extract(payload_json, '$.cardTurnCompletedUpdated'), 0) <> 1
    `).run(chatId, turnId).changes);
    return mark.immediate();
  }

  listUnfinishedApprovalTurnCards(): ApprovalCardDeliveryRecord[] {
    const rows = this.#db.prepare<[], {
      idempotency_key: string;
      approval_generation_ref: string;
      payload_json: string;
      state: OutboundIntent["state"];
      result_json: string | null;
    }>(`
      SELECT idempotency_key, approval_generation_ref, payload_json, state, result_json
      FROM outbound_intents
      WHERE kind = 'feishu-approval' AND state = 'completed'
        AND approval_generation_ref IS NOT NULL
        AND json_extract(payload_json, '$.turnCompleted') = 1
        AND COALESCE(json_extract(payload_json, '$.cardTurnCompletedUpdated'), 0) <> 1
        AND json_type(payload_json, '$.cardMessageId') = 'text'
        AND json_type(payload_json, '$.cardId') = 'text'
        AND COALESCE(json_extract(result_json, '$.decision'), '') NOT IN ('deny', 'cancel', 'server_resolved')
      ORDER BY created_at ASC, idempotency_key COLLATE BINARY ASC
    `).all();
    return rows.flatMap((row) => {
      const payload = JSON.parse(row.payload_json) as { cardMessageId?: unknown; cardId?: unknown; expiresAt?: unknown };
      if (typeof payload.cardMessageId !== "string" || typeof payload.cardId !== "string" || typeof payload.expiresAt !== "number") return [];
      return [{
        requestRef: row.idempotency_key,
        approvalGenerationRef: row.approval_generation_ref,
        messageId: payload.cardMessageId,
        cardId: payload.cardId,
        expiresAt: payload.expiresAt,
        state: row.state,
        result: row.result_json === null ? null : JSON.parse(row.result_json),
      }];
    });
  }

  markApprovalTurnCardUpdated(requestRef: string, approvalGenerationRef: string): boolean {
    assertApprovalReference("requestRef", requestRef, "approval-request:");
    assertApprovalReference("approvalGenerationRef", approvalGenerationRef, "approval-generation:");
    const mark = this.#db.transaction(() => this.#db.prepare<[string, string]>(`
      UPDATE outbound_intents
      SET payload_json = json_set(payload_json, '$.cardTurnCompletedUpdated', 1)
      WHERE idempotency_key = ? AND kind = 'feishu-approval' AND approval_generation_ref = ?
        AND json_extract(payload_json, '$.turnCompleted') = 1
    `).run(requestRef, approvalGenerationRef).changes === 1);
    return mark.immediate();
  }

  markPendingApprovalGenerationNeedsConfirmation(approvalGenerationRef: string): number {
    const mark = this.#db.transaction((generationRef: string) => {
      this.#db.prepare<[string]>(`
        DELETE FROM outbound_intent_leases
        WHERE idempotency_key IN (
          SELECT idempotency_key FROM outbound_intents
          WHERE kind = 'feishu-approval' AND approval_generation_ref = ? AND state = 'pending'
        )
      `).run(generationRef);
      return this.#db.prepare<[string]>(`
        UPDATE outbound_intents
        SET state = 'needs_confirmation'
        WHERE kind = 'feishu-approval' AND approval_generation_ref = ? AND state = 'pending'
      `).run(generationRef).changes;
    });
    return mark.immediate(approvalGenerationRef);
  }

  markApprovalIntentNeedsConfirmation(requestRef: string, approvalGenerationRef: string): OutboundIntent {
    const mark = this.#db.transaction(() => {
      const changed = this.#db.prepare<[string, string]>(`
        UPDATE outbound_intents
        SET state = 'needs_confirmation'
        WHERE idempotency_key = ? AND kind = 'feishu-approval'
          AND approval_generation_ref = ? AND state = 'pending'
      `).run(requestRef, approvalGenerationRef).changes;
      if (changed === 1) this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(requestRef);
      return this.findApprovalIntent(requestRef, approvalGenerationRef);
    });
    const intent = mark.immediate();
    if (intent === null) throw new Error(`Unknown approval intent: ${requestRef}`);
    return intent;
  }

  completeApprovalIntent(
    requestRef: string,
    approvalGenerationRef: string,
    result: unknown = null,
    completedAt = Date.now(),
  ): ApprovalIntentCompletionResult {
    const complete = this.#db.transaction(() => {
      const changed = this.#db.prepare<[string, number, string, string]>(`
        UPDATE outbound_intents
        SET state = 'completed', result_json = ?, completed_at = ?
        WHERE idempotency_key = ? AND kind = 'feishu-approval'
          AND approval_generation_ref = ? AND state = 'pending'
      `).run(JSON.stringify(result), completedAt, requestRef, approvalGenerationRef).changes;
      if (changed === 1) this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(requestRef);
      return { intent: this.findApprovalIntent(requestRef, approvalGenerationRef), completed: changed === 1 };
    });
    const completed = complete.immediate();
    if (completed.intent === null) throw new Error(`Unknown approval intent: ${requestRef}`);
    return { intent: completed.intent, completed: completed.completed };
  }

  claimExactApprovalResponse(input: ExactApprovalResponseClaimInput): { claimed: boolean } {
    assertApprovalReference("requestRef", input.requestRef, "approval-request:");
    assertApprovalReference("approvalGenerationRef", input.approvalGenerationRef, "approval-generation:");
    const claim = this.#db.transaction((value: ExactApprovalResponseClaimInput) => {
      if (value.expiresAt <= value.now) return { claimed: false };
      const eligible = this.#db
        .prepare<
          [string, string, string, string, string, string],
          { found: number }
        >(`
          SELECT 1 AS found
          FROM outbound_intents
          INNER JOIN chats
            ON chats.thread_id = ? AND chats.chat_id = ? AND chats.state = 'active'
          INNER JOIN threads ON threads.thread_id = chats.thread_id
          WHERE outbound_intents.idempotency_key = ?
            AND outbound_intents.kind = 'feishu-approval'
            AND outbound_intents.approval_generation_ref = ?
            AND outbound_intents.state = 'pending'
            AND threads.project_key = ?
            AND threads.cwd = ?
        `)
        .get(
          value.threadId,
          value.chatId,
          value.requestRef,
          value.approvalGenerationRef,
          value.projectKey,
          value.expectedMappingCwd,
        );
      if (eligible === undefined) return { claimed: false };
      const inserted = this.#db
        .prepare<
          [string, string, string, string, string, string, string, string, string, number, number]
        >(`
          INSERT OR IGNORE INTO approval_rule_commits (
            request_ref, approval_generation_ref, owner_token, project_ref,
            thread_id, chat_id, operation_fingerprint, mapping_cwd_fingerprint,
            protocol_method, decision_family, expires_at, state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'once', ?, 'responding', ?)
        `)
        .run(
          value.requestRef,
          value.approvalGenerationRef,
          value.ownerToken,
          value.projectRef,
          value.threadId,
          value.chatId,
          value.operationFingerprint,
          value.mappingCwdFingerprint,
          value.protocolMethod,
          value.expiresAt,
          value.now,
        );
      return { claimed: inserted.changes === 1 };
    });
    return claim.immediate(input);
  }

  markExactApprovalResponseWritten(
    requestRef: string,
    approvalGenerationRef: string,
    ownerToken: string,
    writtenAt = Date.now(),
  ): boolean {
    const mark = this.#db.transaction(() =>
      this.#db
        .prepare<[number, string, string, string]>(`
          UPDATE approval_rule_commits
          SET state = 'response_written', response_written_at = ?
          WHERE request_ref = ? AND approval_generation_ref = ?
            AND owner_token = ? AND state = 'responding'
        `)
        .run(writtenAt, requestRef, approvalGenerationRef, ownerToken).changes === 1,
    );
    return mark.immediate();
  }

  commitExactRuleFromApproval(input: ExactApprovalRuleCommitInput): ExactApprovalRuleCommitResult {
    assertApprovalReference("requestRef", input.requestRef, "approval-request:");
    assertApprovalReference("approvalGenerationRef", input.approvalGenerationRef, "approval-generation:");
    const commit = this.#db.transaction((value: ExactApprovalRuleCommitInput): ExactApprovalRuleCommitResult => {
      const row = this.#db
        .prepare<[string], ExactApprovalRuleCommitRow>(`
          SELECT approval_rule_commits.request_ref,
                 approval_rule_commits.approval_generation_ref,
                 approval_rule_commits.owner_token,
                 approval_rule_commits.project_ref,
                 approval_rule_commits.thread_id,
                 approval_rule_commits.chat_id,
                 approval_rule_commits.operation_fingerprint,
                 approval_rule_commits.mapping_cwd_fingerprint,
                 approval_rule_commits.protocol_method,
                 approval_rule_commits.decision_family,
                 approval_rule_commits.expires_at,
                 approval_rule_commits.state,
                 outbound_intents.kind AS intent_kind,
                 outbound_intents.approval_generation_ref AS intent_generation_ref,
                 outbound_intents.state AS intent_state
          FROM approval_rule_commits
          INNER JOIN outbound_intents
            ON outbound_intents.idempotency_key = approval_rule_commits.request_ref
          WHERE approval_rule_commits.request_ref = ?
        `)
        .get(value.requestRef);
      if (
        row === undefined ||
        row.approval_generation_ref !== value.approvalGenerationRef ||
        row.intent_kind !== "feishu-approval" ||
        row.intent_generation_ref !== value.approvalGenerationRef
      ) {
        return { committed: false, reason: "wrong_state" };
      }
      if (row.owner_token !== value.ownerToken) return { committed: false, reason: "lost_owner" };
      if (row.state === "revoked") return { committed: false, reason: "revoked" };
      if (row.state !== "response_written" || row.intent_state !== "pending") {
        return { committed: false, reason: "wrong_state" };
      }
      if (row.expires_at <= value.now) return { committed: false, reason: "expired" };
      if (row.thread_id !== value.threadId || row.chat_id !== value.chatId) {
        return { committed: false, reason: "mapping_changed" };
      }
      const liveMapping = this.#db
        .prepare<[string, string, string, string], { found: number }>(`
          SELECT 1 AS found
          FROM chats
          INNER JOIN threads ON threads.thread_id = chats.thread_id
          WHERE chats.thread_id = ? AND chats.chat_id = ? AND chats.state = 'active'
            AND threads.project_key = ? AND threads.cwd = ?
        `)
        .get(value.threadId, value.chatId, value.projectKey, value.expectedMappingCwd);
      if (liveMapping === undefined) return { committed: false, reason: "mapping_changed" };
      if (
        row.project_ref !== value.projectRef ||
        row.mapping_cwd_fingerprint !== value.mappingCwdFingerprint ||
        row.protocol_method !== value.protocolMethod
      ) {
        return { committed: false, reason: "snapshot_changed" };
      }
      if (row.operation_fingerprint !== value.finalOperationFingerprint) {
        return { committed: false, reason: "snapshot_changed" };
      }

      this.#db
        .prepare<[string, string, string, number]>(`
          INSERT INTO approval_rules (
            project_ref, fingerprint, decision, protocol_method, decision_family, created_at
          ) VALUES (?, ?, 'allow', ?, 'once', ?)
          ON CONFLICT(project_ref, fingerprint) DO NOTHING
        `)
        .run(value.projectRef, value.finalOperationFingerprint, value.protocolMethod, value.now);
      const persistedRule = this.#db
        .prepare<
          [string, string],
          { decision: string; protocol_method: string; decision_family: string }
        >(`
          SELECT decision, protocol_method, decision_family
          FROM approval_rules
          WHERE project_ref = ? AND fingerprint = ?
        `)
        .get(value.projectRef, value.finalOperationFingerprint);
      if (
        persistedRule === undefined ||
        persistedRule.decision !== "allow" ||
        persistedRule.protocol_method !== value.protocolMethod ||
        persistedRule.decision_family !== "once"
      ) {
        return { committed: false, reason: "wrong_state" };
      }

      const commitChanged = this.#db
        .prepare<[number, string, string, string]>(`
          UPDATE approval_rule_commits
          SET state = 'committed', completed_at = ?
          WHERE request_ref = ? AND approval_generation_ref = ?
            AND owner_token = ? AND state = 'response_written'
        `)
        .run(value.now, value.requestRef, value.approvalGenerationRef, value.ownerToken).changes;
      const intentChanged = this.#db
        .prepare<[number, string, string]>(`
          UPDATE outbound_intents
          SET state = 'completed', completed_at = ?
          WHERE idempotency_key = ? AND kind = 'feishu-approval'
            AND approval_generation_ref = ? AND state = 'pending'
        `)
        .run(value.now, value.requestRef, value.approvalGenerationRef).changes;
      if (commitChanged !== 1 || intentChanged !== 1) {
        throw new Error("Exact approval rule commit lost its transactional state");
      }
      this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(value.requestRef);
      return { committed: true };
    });
    return commit.immediate(input);
  }

  revokeExactApprovalCommit(
    requestRef: string,
    approvalGenerationRef: string,
    reason: string,
    now = Date.now(),
  ): boolean {
    const revoke = this.#db.transaction(() =>
      this.#db
        .prepare<[string, number, string, string]>(`
          UPDATE approval_rule_commits
          SET state = 'revoked', terminal_reason = ?, completed_at = ?
          WHERE request_ref = ? AND approval_generation_ref = ?
            AND state IN ('responding', 'response_written')
        `)
        .run(reason, now, requestRef, approvalGenerationRef).changes === 1,
    );
    return revoke.immediate();
  }

  revokeExactApprovalGeneration(
    approvalGenerationRef: string,
    reason: string,
    now = Date.now(),
  ): number {
    const revoke = this.#db.transaction(() =>
      this.#db
        .prepare<[string, number, string]>(`
          UPDATE approval_rule_commits
          SET state = 'revoked', terminal_reason = ?, completed_at = ?
          WHERE approval_generation_ref = ?
            AND state IN ('responding', 'response_written')
        `)
        .run(reason, now, approvalGenerationRef).changes,
    );
    return revoke.immediate();
  }

  /** Returns only unresolved intents so callers can conservatively recover external operations after a restart. */
  findPendingOutboundIntents(kind: string): OutboundIntent[] {
    return this.#db
      .prepare<[string], OutboundIntentRow>(`
        SELECT idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
        FROM outbound_intents
        WHERE kind = ? AND state = 'pending'
        ORDER BY created_at ASC, idempotency_key COLLATE BINARY ASC
      `)
      .all(kind)
      .map(outboundIntentFromRow);
  }

  /** Updates durable lifecycle metadata without falsely declaring the external operation complete. */
  updatePendingOutboundIntentPayload(idempotencyKey: string, payload: unknown): OutboundIntent {
    this.#db
      .prepare<[string, string]>(`
        UPDATE outbound_intents
        SET payload_json = ?
        WHERE idempotency_key = ? AND state = 'pending'
      `)
      .run(JSON.stringify(payload), idempotencyKey);
    const intent = this.findOutboundIntent(idempotencyKey);
    if (intent === null) throw new Error(`Unknown outbound intent: ${idempotencyKey}`);
    return intent;
  }

  /**
   * Updates an unresolved intent only while the caller still owns its lease.
   * This is deliberately boolean so callers cannot accidentally treat a lost
   * ownership race as a successful state transition.
   */
  updatePendingOutboundIntentAttemptPayload(idempotencyKey: string, ownerToken: string, payload: unknown): boolean {
    return (
      this.#db
        .prepare<[string, string, string]>(`
          UPDATE outbound_intents
          SET payload_json = ?
          WHERE idempotency_key = ?
            AND state = 'pending'
            AND EXISTS (
              SELECT 1 FROM outbound_intent_leases
              WHERE outbound_intent_leases.idempotency_key = outbound_intents.idempotency_key
                AND outbound_intent_leases.owner_token = ?
            )
        `)
        .run(JSON.stringify(payload), idempotencyKey, ownerToken).changes === 1
    );
  }

  /** Atomically persists a FIFO continuation and completes its inbound claim. */
  completeInboundQueueAttempt(input: InboundQueueAttemptInput): boolean {
    const complete = this.#db.transaction((value: InboundQueueAttemptInput) => {
      const owned = this.#db
        .prepare<[string, string], { idempotency_key: string }>(`
          SELECT idempotency_key FROM outbound_intent_leases
          WHERE idempotency_key = ? AND owner_token = ?
        `)
        .get(value.idempotencyKey, value.ownerToken);
      if (owned === undefined) return false;
      const updated = this.#db
        .prepare<[string, string]>(`
          UPDATE outbound_intents
          SET payload_json = ?
          WHERE idempotency_key = ? AND state = 'pending'
        `)
        .run(JSON.stringify(value.payload), value.idempotencyKey);
      if (updated.changes !== 1) return false;
      this.#queue.enqueue(value.input);
      const completed = this.#db
        .prepare<[string, number, string, string]>(`
          UPDATE outbound_intents
          SET state = 'completed', result_json = ?, completed_at = ?
          WHERE idempotency_key = ? AND state = 'pending'
            AND EXISTS (
              SELECT 1 FROM outbound_intent_leases
              WHERE outbound_intent_leases.idempotency_key = outbound_intents.idempotency_key
                AND outbound_intent_leases.owner_token = ?
            )
        `)
        .run(JSON.stringify({ queued: true }), value.completedAt ?? Date.now(), value.idempotencyKey, value.ownerToken);
      if (completed.changes === 1) this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(value.idempotencyKey);
      return completed.changes === 1;
    });
    return complete.immediate(input);
  }

  /**
   * Registers the exact returned turn and its Feishu origin in one SQLite
   * transaction. Hooks can therefore classify the turn before any stream
   * chunk is made visible.
   */
  bindInboundTurnAttempt(input: InboundTurnAttemptBindingInput): boolean {
    const bind = this.#db.transaction((value: InboundTurnAttemptBindingInput) => {
      const updated = this.#db
        .prepare<[string, string, string]>(`
          UPDATE outbound_intents
          SET payload_json = ?
          WHERE idempotency_key = ? AND state = 'pending'
            AND EXISTS (
              SELECT 1 FROM outbound_intent_leases
              WHERE outbound_intent_leases.idempotency_key = outbound_intents.idempotency_key
                AND outbound_intent_leases.owner_token = ?
            )
        `)
        .run(JSON.stringify(value.payload), value.idempotencyKey, value.ownerToken);
      if (updated.changes !== 1) return false;
      this.#db
        .prepare<[string, string, number]>(`
          INSERT INTO outbound_intents (idempotency_key, kind, payload_json, state, created_at)
          VALUES (?, 'feishu-origin', ?, 'completed', ?)
          ON CONFLICT(idempotency_key) DO NOTHING
        `)
        .run(`feishu-origin:${value.turnId}`, JSON.stringify(value.originPayload), Date.now());
      return true;
    });
    return bind.immediate(input);
  }

  claimOutboundIntentAttempt(input: OutboundIntentAttemptClaimInput): OutboundIntentAttemptClaim {
    const claim = this.#db.transaction((claimInput: OutboundIntentAttemptClaimInput) => {
      let intent = this.findOutboundIntent(claimInput.intent.idempotencyKey);
      let isNew = false;
      if (intent === null) {
        this.#db
          .prepare<[string, string, string, number]>(`
            INSERT INTO outbound_intents (
              idempotency_key, kind, payload_json, state, created_at
            ) VALUES (?, ?, ?, 'pending', ?)
          `)
          .run(
            claimInput.intent.idempotencyKey,
            claimInput.intent.kind,
            JSON.stringify(claimInput.intent.payload),
            claimInput.intent.createdAt ?? claimInput.now,
          );
        intent = this.findOutboundIntent(claimInput.intent.idempotencyKey);
        if (intent === null) throw new Error("Failed to persist outbound intent");
        isNew = true;
      }
      if (intent.state !== "pending") return { intent, acquired: false, isNew };

      const existingLease = this.#db
        .prepare<[string], OutboundIntentLeaseRow>(`
          SELECT owner_token, lease_expires_at
          FROM outbound_intent_leases
          WHERE idempotency_key = ?
        `)
        .get(intent.idempotencyKey);
      if (
        existingLease !== undefined &&
        existingLease.owner_token !== claimInput.ownerToken &&
        existingLease.lease_expires_at > claimInput.now
      ) {
        return { intent, acquired: false, isNew };
      }

      this.#db
        .prepare<[string, string, number]>(`
          INSERT INTO outbound_intent_leases (idempotency_key, owner_token, lease_expires_at)
          VALUES (?, ?, ?)
          ON CONFLICT(idempotency_key) DO UPDATE SET
            owner_token = excluded.owner_token,
            lease_expires_at = excluded.lease_expires_at
        `)
        .run(intent.idempotencyKey, claimInput.ownerToken, claimInput.leaseExpiresAt);
      return { intent, acquired: true, isNew };
    });
    return claim.immediate(input);
  }

  /**
   * Production-only recovery after the process singleton has been acquired.
   * Taking over here is safe because the caller has proved the prior bridge
   * process cannot still own Hook IPC; ordinary runners must use normal claim.
   */
  takeOverOutboundIntentAttempt(input: OutboundIntentAttemptClaimInput): OutboundIntentAttemptClaim {
    const takeOver = this.#db.transaction((claimInput: OutboundIntentAttemptClaimInput) => {
      const intent = this.findOutboundIntent(claimInput.intent.idempotencyKey);
      if (intent === null || intent.state !== "pending") {
        return { intent: intent ?? this.recordOutboundIntent(claimInput.intent), acquired: false, isNew: false };
      }
      this.#db.prepare<[string, string, number]>(`
        INSERT INTO outbound_intent_leases (idempotency_key, owner_token, lease_expires_at)
        VALUES (?, ?, ?)
        ON CONFLICT(idempotency_key) DO UPDATE SET owner_token = excluded.owner_token, lease_expires_at = excluded.lease_expires_at
      `).run(intent.idempotencyKey, claimInput.ownerToken, claimInput.leaseExpiresAt);
      return { intent, acquired: true, isNew: false };
    });
    return takeOver.immediate(input);
  }

  /**
   * Atomically reserves both Feishu delivery aliases and the outbound intent
   * lease. Alias rows cascade away on token-owned reset, so a known pre-start
   * failure is safely retryable without a permanent message claim.
   */
  claimInboundFeishuAttempt(input: InboundFeishuAttemptClaimInput): OutboundIntentAttemptClaim {
    const claim = this.#db.transaction((claimInput: InboundFeishuAttemptClaimInput) => {
      const aliases = [`event:${claimInput.eventId}`, `message:${claimInput.messageId}`];
      const rows = this.#db
        .prepare<[string, string], { idempotency_key: string }>(`
          SELECT idempotency_key FROM inbound_message_aliases WHERE alias IN (?, ?)
        `)
        .all(aliases[0]!, aliases[1]!);
      const targets = [...new Set(rows.map((row) => row.idempotency_key))];
      if (targets.length > 1) throw new InboundAliasCollisionError();
      const idempotencyKey = targets[0] ?? claimInput.intent.idempotencyKey;
      let intent = this.findOutboundIntent(idempotencyKey);
      let isNew = false;
      if (intent === null) {
        this.#db
          .prepare<[string, string, string, number]>(`
            INSERT INTO outbound_intents (idempotency_key, kind, payload_json, state, created_at)
            VALUES (?, ?, ?, 'pending', ?)
          `)
          .run(idempotencyKey, claimInput.intent.kind, JSON.stringify(claimInput.intent.payload), claimInput.intent.createdAt ?? claimInput.now);
        intent = this.findOutboundIntent(idempotencyKey);
        if (intent === null) throw new Error("Failed to persist inbound intent");
        isNew = true;
      }
      for (const alias of aliases) {
        this.#db.prepare<[string, string]>(`
          INSERT INTO inbound_message_aliases (alias, idempotency_key)
          VALUES (?, ?)
          ON CONFLICT(alias) DO NOTHING
        `).run(alias, idempotencyKey);
      }
      if (intent.state !== "pending") return { intent, acquired: false, isNew };
      const lease = this.#db.prepare<[string], OutboundIntentLeaseRow>(`
        SELECT owner_token, lease_expires_at FROM outbound_intent_leases WHERE idempotency_key = ?
      `).get(idempotencyKey);
      if (lease !== undefined && lease.owner_token !== claimInput.ownerToken && lease.lease_expires_at > claimInput.now) return { intent, acquired: false, isNew };
      this.#db.prepare<[string, string, number]>(`
        INSERT INTO outbound_intent_leases (idempotency_key, owner_token, lease_expires_at)
        VALUES (?, ?, ?)
        ON CONFLICT(idempotency_key) DO UPDATE SET owner_token = excluded.owner_token, lease_expires_at = excluded.lease_expires_at
      `).run(idempotencyKey, claimInput.ownerToken, claimInput.leaseExpiresAt);
      return { intent, acquired: true, isNew };
    });
    return claim.immediate(input);
  }

  renewOutboundIntentAttempt(idempotencyKey: string, ownerToken: string, leaseExpiresAt: number): boolean {
    return (
      this.#db
        .prepare<[number, string, string]>(`
          UPDATE outbound_intent_leases
          SET lease_expires_at = ?
          WHERE idempotency_key = ?
            AND owner_token = ?
            AND EXISTS (
              SELECT 1 FROM outbound_intents
              WHERE outbound_intents.idempotency_key = outbound_intent_leases.idempotency_key
                AND outbound_intents.state = 'pending'
            )
        `)
        .run(leaseExpiresAt, idempotencyKey, ownerToken).changes === 1
    );
  }

  releaseOutboundIntentAttempt(idempotencyKey: string, ownerToken: string): boolean {
    return (
      this.#db
        .prepare<[string, string]>(`
          DELETE FROM outbound_intent_leases
          WHERE idempotency_key = ? AND owner_token = ?
        `)
        .run(idempotencyKey, ownerToken).changes === 1
    );
  }

  resetOutboundIntentAttempt(idempotencyKey: string, ownerToken: string): boolean {
    const reset = this.#db.transaction(() => {
      const owned = this.#db
        .prepare<[string, string], { idempotency_key: string }>(`
          SELECT idempotency_key
          FROM outbound_intent_leases
          WHERE idempotency_key = ? AND owner_token = ?
        `)
        .get(idempotencyKey, ownerToken);
      if (owned === undefined) return false;
      return (
        this.#db
          .prepare<[string]>(`
            DELETE FROM outbound_intents
            WHERE idempotency_key = ? AND state = 'pending'
          `)
          .run(idempotencyKey).changes === 1
      );
    });
    return reset.immediate();
  }

  finalizeChatCreationResult(input: FinalizeChatCreationInput): FinalizeChatCreationResult {
    const finalize = this.#db.transaction((finalizeInput: FinalizeChatCreationInput) => {
      const intent = this.findOutboundIntent(finalizeInput.idempotencyKey);
      if (intent === null) throw new Error(`Unknown outbound intent: ${finalizeInput.idempotencyKey}`);
      const payload = intent.payload;
      if (
        intent.kind !== "create-chat" ||
        !isRecord(payload) ||
        payload.threadId !== finalizeInput.threadId ||
        payload.uuid !== finalizeInput.expectedUuid ||
        payload.expectedName !== finalizeInput.expectedName
      ) {
        return { status: "conflict" as const, intent, mapping: this.findThreadChatMapping(finalizeInput.threadId) };
      }

      const existingResult = isRecord(intent.result) ? intent.result.chatId : undefined;
      if (intent.state === "completed" && existingResult !== finalizeInput.chatId) {
        return { status: "conflict" as const, intent, mapping: this.findThreadChatMapping(finalizeInput.threadId) };
      }
      const mapping = this.findThreadChatMapping(finalizeInput.threadId);
      if (
        mapping !== null &&
        (mapping.state === "active" || mapping.state === "frozen") &&
        mapping.chatId !== finalizeInput.chatId
      ) {
        return { status: "conflict" as const, intent, mapping };
      }
      const returnedChatMapping = this.findChatMappingByChatId(finalizeInput.chatId);
      if (
        returnedChatMapping !== null &&
        (mapping === null ||
          mapping.chatId !== finalizeInput.chatId ||
          mapping.state === "frozen" ||
          returnedChatMapping.threadId !== finalizeInput.threadId ||
          returnedChatMapping.state === "frozen")
      ) {
        return { status: "conflict" as const, intent, mapping };
      }

      this.#db
        .prepare<[string, number, string]>(`
          UPDATE outbound_intents
          SET state = 'completed', result_json = ?, completed_at = ?
          WHERE idempotency_key = ?
        `)
        .run(JSON.stringify({ chatId: finalizeInput.chatId }), finalizeInput.completedAt ?? Date.now(), intent.idempotencyKey);
      this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(intent.idempotencyKey);
      this.bindThreadChat({
        threadId: finalizeInput.threadId,
        chatId: finalizeInput.chatId,
        projectKey: finalizeInput.projectKey,
        cwd: finalizeInput.cwd,
        expectedName: finalizeInput.expectedName,
      });
      const completed = this.findOutboundIntent(intent.idempotencyKey);
      if (completed === null) throw new Error(`Unknown outbound intent: ${intent.idempotencyKey}`);
      return { status: "mapped" as const, intent: completed, mapping: this.findThreadChatMapping(finalizeInput.threadId) };
    });
    return finalize.immediate(input);
  }

  completeOutboundIntentAttempt(
    idempotencyKey: string,
    ownerToken: string,
    result: unknown = null,
    completedAt = Date.now(),
  ): OutboundIntentAttemptCompletion {
    const complete = this.#db.transaction(() => {
      const updated = this.#db
        .prepare<[string, number, string, string]>(`
          UPDATE outbound_intents
          SET state = 'completed', result_json = ?, completed_at = ?
          WHERE idempotency_key = ?
            AND state = 'pending'
            AND EXISTS (
              SELECT 1 FROM outbound_intent_leases
              WHERE outbound_intent_leases.idempotency_key = outbound_intents.idempotency_key
                AND outbound_intent_leases.owner_token = ?
            )
        `)
        .run(JSON.stringify(result), completedAt, idempotencyKey, ownerToken);
      if (updated.changes === 1) {
        this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(idempotencyKey);
      }
      const intent = this.findOutboundIntent(idempotencyKey);
      if (intent === null) throw new Error(`Unknown outbound intent: ${idempotencyKey}`);
      return { intent, completed: updated.changes === 1 };
    });
    return complete.immediate();
  }

  markOutboundIntentAttemptNeedsConfirmation(
    idempotencyKey: string,
    ownerToken: string,
  ): OutboundIntentAttemptConfirmation {
    const mark = this.#db.transaction(() => {
      const updated = this.#db
        .prepare<[string, string]>(`
          UPDATE outbound_intents
          SET state = 'needs_confirmation'
          WHERE idempotency_key = ?
            AND state = 'pending'
            AND EXISTS (
              SELECT 1 FROM outbound_intent_leases
              WHERE outbound_intent_leases.idempotency_key = outbound_intents.idempotency_key
                AND outbound_intent_leases.owner_token = ?
            )
        `)
        .run(idempotencyKey, ownerToken);
      if (updated.changes === 1) {
        this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(idempotencyKey);
      }
      const intent = this.findOutboundIntent(idempotencyKey);
      if (intent === null) throw new Error(`Unknown outbound intent: ${idempotencyKey}`);
      return { intent, marked: updated.changes === 1 };
    });
    return mark.immediate();
  }

  markOutboundIntentNeedsConfirmation(idempotencyKey: string): OutboundIntent {
    const mark = this.#db.transaction(() => {
      this.#db
        .prepare<[string]>(`
          UPDATE outbound_intents
          SET state = 'needs_confirmation'
          WHERE idempotency_key = ? AND state = 'pending'
        `)
        .run(idempotencyKey);
      this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(idempotencyKey);
      return this.findOutboundIntent(idempotencyKey);
    });
    const intent = mark();
    if (intent === null) throw new Error(`Unknown outbound intent: ${idempotencyKey}`);
    return intent;
  }

  completeOutboundIntent(idempotencyKey: string, result: unknown = null, completedAt = Date.now()): OutboundIntent {
    const complete = this.#db.transaction(() => {
      this.#db
        .prepare<[string, number, string]>(`
          UPDATE outbound_intents
          SET state = 'completed', result_json = ?, completed_at = ?
          WHERE idempotency_key = ? AND state = 'pending'
        `)
        .run(JSON.stringify(result), completedAt, idempotencyKey);
      this.#db.prepare<[string]>("DELETE FROM outbound_intent_leases WHERE idempotency_key = ?").run(idempotencyKey);
      const row = this.#db
        .prepare<[string], OutboundIntentRow>(`
          SELECT idempotency_key, kind, payload_json, state, result_json, created_at, completed_at
          FROM outbound_intents
          WHERE idempotency_key = ?
        `)
        .get(idempotencyKey);
      if (row === undefined) {
        throw new Error(`Unknown outbound intent: ${idempotencyKey}`);
      }
      return row;
    });
    return outboundIntentFromRow(complete());
  }

  setOutboundIntentResult(idempotencyKey: string, result: unknown, completedAt = Date.now()): OutboundIntent {
    this.#db
      .prepare<[string, number, string]>(`
        UPDATE outbound_intents
        SET state = 'completed', result_json = ?, completed_at = ?
        WHERE idempotency_key = ?
      `)
      .run(JSON.stringify(result), completedAt, idempotencyKey);
    const intent = this.findOutboundIntent(idempotencyKey);
    if (intent === null) throw new Error(`Unknown outbound intent: ${idempotencyKey}`);
    return intent;
  }

  enqueueInput(input: PendingInput): void {
    this.#queue.enqueue(input);
  }

  discardPendingInputsBefore(cutoff: number): number {
    return this.#db.prepare<[number]>(`
      DELETE FROM pending_inputs
      WHERE state = 'pending' AND created_at < ?
    `).run(cutoff).changes;
  }

  listPendingInputThreadIds(): string[] {
    return this.#db.prepare<[], { thread_id: string }>(`
      SELECT DISTINCT thread_id
      FROM pending_inputs
      WHERE state = 'pending'
      ORDER BY thread_id COLLATE BINARY ASC
    `).all().map((row) => row.thread_id);
  }

  claimPendingInputForUi(input: UiInputClaimInput): PendingInput | null {
    type Row = { thread_id: string; message_id: string; created_at: number; text: string; attachments_json: string };
    const claim = this.#db.transaction((value: UiInputClaimInput): PendingInput | null => {
      const row = this.#db.prepare<[string, string], Row>(`
        SELECT thread_id, message_id, created_at, text, attachments_json
        FROM pending_inputs
        WHERE thread_id = ? AND message_id = ? AND state = 'pending'
      `).get(value.threadId, value.messageId);
      if (row === undefined) return null;
      const attachments = JSON.parse(row.attachments_json) as PendingInput["attachments"];
      if (attachments.length !== 0) return null;
      const updated = this.#db.prepare<[number, string, string]>(`
        UPDATE pending_inputs SET state = 'claimed', claimed_at = ?
        WHERE thread_id = ? AND message_id = ? AND state = 'pending'
      `).run(value.now, value.threadId, value.messageId);
      if (updated.changes !== 1) return null;
      this.#db.prepare<[string, string, string, string, number]>(`
        INSERT INTO ui_input_deliveries(message_id, thread_id, prompt_fingerprint, state, owner_token, created_at)
        VALUES (?, ?, ?, 'ui_issuing', ?, ?)
      `).run(value.messageId, value.threadId, uiPromptFingerprint(row.text), value.ownerToken, value.now);
      return { threadId: row.thread_id, messageId: row.message_id, createdAt: row.created_at, text: row.text, attachments };
    });
    return claim.immediate(input);
  }

  claimNextPendingInputForUi(input: UiInputQueueClaimInput): PendingInput | null {
    type Row = { thread_id: string; message_id: string; created_at: number; text: string; attachments_json: string };
    const claim = this.#db.transaction((value: UiInputQueueClaimInput): PendingInput | null => {
      const row = this.#db.prepare<[string], Row>(`
        SELECT thread_id, message_id, created_at, text, attachments_json
        FROM pending_inputs
        WHERE thread_id = ? AND state = 'pending'
        ORDER BY created_at ASC, message_id COLLATE BINARY ASC LIMIT 1
      `).get(value.threadId);
      if (row === undefined) return null;
      const attachments = JSON.parse(row.attachments_json) as PendingInput["attachments"];
      if (attachments.length !== 0) return null;
      const updated = this.#db.prepare<[number, string]>(`
        UPDATE pending_inputs SET state = 'claimed', claimed_at = ?
        WHERE message_id = ? AND state = 'pending'
      `).run(value.now, row.message_id);
      if (updated.changes !== 1) return null;
      this.#db.prepare<[string, string, string, string, number]>(`
        INSERT INTO ui_input_deliveries(message_id, thread_id, prompt_fingerprint, state, owner_token, created_at)
        VALUES (?, ?, ?, 'ui_issuing', ?, ?)
      `).run(row.message_id, value.threadId, uiPromptFingerprint(row.text), value.ownerToken, value.now);
      return { threadId: row.thread_id, messageId: row.message_id, createdAt: row.created_at, text: row.text, attachments };
    });
    return claim.immediate(input);
  }

  resetPendingInputFromUi(messageId: string, ownerToken: string): boolean {
    const reset = this.#db.transaction(() => {
      const deleted = this.#db.prepare<[string, string]>(`
        DELETE FROM ui_input_deliveries
        WHERE message_id = ? AND owner_token = ? AND state = 'ui_issuing'
      `).run(messageId, ownerToken);
      if (deleted.changes !== 1) return false;
      this.#db.prepare<[string]>(`
        UPDATE pending_inputs SET state = 'pending', claimed_at = NULL
        WHERE message_id = ? AND state = 'claimed'
      `).run(messageId);
      return true;
    });
    return reset.immediate();
  }

  markPendingInputUiIssued(messageId: string, ownerToken: string, issuedAt = Date.now()): boolean {
    return this.#db.prepare<[number, string, string]>(`
      UPDATE ui_input_deliveries SET state = 'ui_issued', issued_at = ?
      WHERE message_id = ? AND owner_token = ? AND state = 'ui_issuing'
    `).run(issuedAt, messageId, ownerToken).changes === 1;
  }

  finishPendingInputUiWithoutTurn(messageId: string, ownerToken: string, now = Date.now()): boolean {
    // Steering adds input to an existing turn. Do not steal that turn's unique
    // source-message/card binding or leave this input eligible for queue replay.
    return this.#db.prepare<[number, string, string]>(`
      UPDATE ui_input_deliveries SET state = 'completed', completed_at = ?
      WHERE message_id = ? AND owner_token = ? AND state = 'ui_issuing'
    `).run(now, messageId, ownerToken).changes === 1;
  }

  markPendingInputUiNeedsConfirmation(messageId: string, ownerToken: string): boolean {
    return this.#db.prepare<[string, string]>(`
      UPDATE ui_input_deliveries SET state = 'needs_confirmation'
      WHERE message_id = ? AND owner_token = ? AND state IN ('ui_issuing', 'ui_issued')
    `).run(messageId, ownerToken).changes === 1;
  }

  bindUiInputTurn(input: { threadId: string; turnId: string; prompt: string; messageId?: string; now?: number }): UiInputTurnBinding | null {
    type Row = { message_id: string };
    const bind = this.#db.transaction((): UiInputTurnBinding | null => {
      const row = this.#db.prepare<[string, string, string | null, string | null], Row>(`
        SELECT message_id FROM ui_input_deliveries
        WHERE thread_id = ? AND prompt_fingerprint = ? AND state = 'ui_issued'
          AND (? IS NULL OR message_id = ?)
        ORDER BY created_at ASC, message_id COLLATE BINARY ASC LIMIT 1
      `).get(input.threadId, uiPromptFingerprint(input.prompt), input.messageId ?? null, input.messageId ?? null);
      if (row === undefined) return null;
      const intentKey = `feishu-turn:${row.message_id}`;
      const originPayload = { intentKey, threadId: input.threadId, messageId: row.message_id, delivery: "ui" };
      this.#db.prepare<[string, string, number, number]>(`
        INSERT OR IGNORE INTO outbound_intents(idempotency_key, kind, payload_json, state, result_json, created_at, completed_at)
        VALUES (?, 'feishu-origin', ?, 'completed', '{}', ?, ?)
      `).run(`feishu-origin:${input.turnId}`, JSON.stringify(originPayload), input.now ?? Date.now(), input.now ?? Date.now());
      const updated = this.#db.prepare<[string, number, string]>(`
        UPDATE ui_input_deliveries SET state = 'completed', turn_id = ?, completed_at = ?
        WHERE message_id = ? AND state = 'ui_issued'
      `).run(input.turnId, input.now ?? Date.now(), row.message_id);
      // The queued placeholder becomes the actual turn's card in the same
      // transaction as its input binding, retaining the Feishu message/card IDs.
      this.#db.prepare<[string, string]>(`
        UPDATE reply_cards SET turn_id = ? WHERE turn_id = ?
      `).run(input.turnId, `feishu:${row.message_id}`);
      return updated.changes === 1 ? { threadId: input.threadId, messageId: row.message_id, turnId: input.turnId, intentKey } : null;
    });
    return bind.immediate();
  }

  claimNextInput(threadId: string): PendingInput | null {
    return this.#queue.claimNext(threadId);
  }

  claimStopHookDelivery(input: StopHookDeliveryInput): StopHookDeliveryResult {
    return this.completeStopHookDelivery(input);
  }

  /**
   * Persists a completed Stop delivery and claims its safe-point input in one
   * SQLite transaction. Call this only after the hook's outbound work succeeds.
   */
  completeStopHookDelivery(input: StopHookDeliveryInput): StopHookDeliveryResult {
    const find = this.#db.prepare<[string], StopHookDeliveryRow>(`
      SELECT continuation_prompt
      FROM hook_deliveries
      WHERE idempotency_key = ?
    `);
    const claim = this.#db.transaction((deliveryInput: StopHookDeliveryInput) => {
      const existing = find.get(deliveryInput.idempotencyKey);
      if (existing !== undefined) {
        return { isNew: false, continuationPrompt: existing.continuation_prompt };
      }

      const continuationPrompt = deliveryInput.allowContinuation
        ? this.#queue.claimNext(deliveryInput.threadId)?.text ?? null
        : null;
      this.#db
        .prepare<[string, string | null, number]>(`
          INSERT INTO hook_deliveries (idempotency_key, continuation_prompt, created_at)
          VALUES (?, ?, ?)
        `)
        .run(deliveryInput.idempotencyKey, continuationPrompt, deliveryInput.createdAt ?? Date.now());
      return { isNew: true, continuationPrompt };
    });
    return claim.immediate(input);
  }

  readStopHookDelivery(idempotencyKey: string): StopHookDeliveryResult | null {
    const row = this.#db
      .prepare<[string], StopHookDeliveryRow>(`
        SELECT continuation_prompt
        FROM hook_deliveries
        WHERE idempotency_key = ?
      `)
      .get(idempotencyKey);
    return row === undefined ? null : { isNew: false, continuationPrompt: row.continuation_prompt };
  }

  saveReplyCardDelivery(input: ReplyCardDelivery): void {
    this.#db
      .prepare<[string, string, string, number]>(`
        INSERT INTO reply_cards (turn_id, message_id, card_id, chunk_index, stream_state)
        VALUES (?, ?, ?, ?, 'processing')
        ON CONFLICT(turn_id, chunk_index) DO UPDATE SET
          message_id = excluded.message_id,
          card_id = excluded.card_id
      `)
      .run(input.turnId, input.messageId, input.cardId, input.chunkIndex);
  }

  /**
   * Records the CardKit ID before issuing the UUID-deduplicated reply. If the
   * process dies after Feishu accepts that reply, the retry can reuse this
   * exact card rather than attach the old message to a newly-created card.
   */
  reserveReplyCardDelivery(input: Omit<ReplyCardDelivery, "messageId">): void {
    this.#db
      .prepare<[string, string, number]>(`
        INSERT INTO reply_cards (turn_id, message_id, card_id, chunk_index, stream_state)
        VALUES (?, '', ?, ?, 'processing')
        ON CONFLICT(turn_id, chunk_index) DO UPDATE SET
          card_id = excluded.card_id
      `)
      .run(input.turnId, input.cardId, input.chunkIndex);
  }

  findReplyCardDeliveries(turnId: string): PersistedReplyCardDelivery[] {
    return this.#db
      .prepare<[string], { turn_id: string; chunk_index: number; card_id: string; message_id: string; stream_state: ReplyState }>(`
        SELECT turn_id, chunk_index, card_id, message_id, stream_state
        FROM reply_cards
        WHERE turn_id = ? AND card_id IS NOT NULL AND message_id <> ''
        ORDER BY chunk_index ASC
      `)
      .all(turnId)
      .map((row) => ({ turnId: row.turn_id, chunkIndex: row.chunk_index, cardId: row.card_id, messageId: row.message_id, streamState: row.stream_state }));
  }

  listProcessingReplyTurnIds(limit = 100): string[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new TypeError("limit must be a positive safe integer");
    return this.#db
      .prepare<[number], { turn_id: string }>(`
        SELECT DISTINCT turn_id
        FROM reply_cards
        WHERE stream_state IN ('processing', 'queued', 'waiting-result')
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(limit)
      .map((row) => row.turn_id);
  }

  reconcileCompletedReplyCardStates(): number {
    return this.#db.prepare(`
      UPDATE reply_cards
      SET stream_state = 'completed'
      WHERE stream_state IN ('processing', 'queued', 'waiting-result')
        AND EXISTS (
          SELECT 1
          FROM outbound_intents
          WHERE outbound_intents.kind = 'desktop-reply'
            AND outbound_intents.state = 'completed'
            AND substr(
              outbound_intents.idempotency_key,
              -(length(reply_cards.turn_id) + 1)
            ) = ':' || reply_cards.turn_id
        )
    `).run().changes;
  }

  markReplyCardStreamState(turnId: string, streamState: ReplyState): number {
    if (turnId.length === 0) throw new TypeError("turnId must not be empty");
    return this.#db.prepare<[ReplyState, string, ReplyState]>(`
      UPDATE reply_cards SET stream_state = ? WHERE turn_id = ?
        AND (? IN ('completed', 'failed', 'interrupted') OR stream_state NOT IN ('completed', 'failed', 'interrupted'))
    `).run(streamState, turnId, streamState).changes;
  }

  findReservedReplyCards(turnId: string): Array<Omit<ReplyCardDelivery, "messageId">> {
    return this.#db
      .prepare<[string], { turn_id: string; chunk_index: number; card_id: string }>(`
        SELECT turn_id, chunk_index, card_id
        FROM reply_cards
        WHERE turn_id = ? AND card_id IS NOT NULL AND message_id = ''
        ORDER BY chunk_index ASC
      `)
      .all(turnId)
      .map((row) => ({ turnId: row.turn_id, chunkIndex: row.chunk_index, cardId: row.card_id }));
  }

  claimReplyCardSequence(turnId: string, cardId: string, minimumSequence = 1): number {
    if (!Number.isInteger(minimumSequence) || minimumSequence < 1 || minimumSequence > 2_147_483_647) {
      throw new TypeError("minimumSequence must be a positive int32");
    }
    const row = this.#db
      .prepare<[number, string, string], { last_version: number }>(`
        UPDATE reply_cards
        SET last_version = MAX(last_version + 1, ?)
        WHERE turn_id = ? AND card_id = ? AND last_version < 2147483647
        RETURNING last_version
      `)
      .get(minimumSequence, turnId, cardId);
    if (row === undefined) throw new Error("Unable to allocate Feishu reply-card sequence");
    return row.last_version;
  }

  readIpcEndpointLease(name: string): IpcEndpointLease | null {
    const row = this.#db
      .prepare<[string], IpcEndpointLeaseRow>(`
        SELECT owner_token, socket_path
        FROM ipc_endpoint_leases
        WHERE name = ?
      `)
      .get(name);
    return row === undefined ? null : { ownerToken: row.owner_token, socketPath: row.socket_path };
  }

  claimIpcEndpointLease(input: IpcEndpointLeaseClaim): boolean {
    if (input.expectedOwnerToken === null) {
      return (
        this.#db
          .prepare<[string, string, string]>(`
            INSERT OR IGNORE INTO ipc_endpoint_leases (name, owner_token, socket_path)
            VALUES (?, ?, ?)
          `)
          .run(input.name, input.ownerToken, input.socketPath).changes === 1
      );
    }
    return (
      this.#db
        .prepare<[string, string, string, string]>(`
          UPDATE ipc_endpoint_leases
          SET owner_token = ?, socket_path = ?
          WHERE name = ? AND owner_token = ?
        `)
        .run(input.ownerToken, input.socketPath, input.name, input.expectedOwnerToken).changes === 1
    );
  }

  releaseIpcEndpointLease(name: string, ownerToken: string): boolean {
    return (
      this.#db
        .prepare<[string, string]>(`
          DELETE FROM ipc_endpoint_leases
          WHERE name = ? AND owner_token = ?
        `)
        .run(name, ownerToken).changes === 1
    );
  }

  saveProjectPolicy(input: ProjectPolicyInput): ProjectPolicy {
    const updatedAt = input.updatedAt ?? Date.now();
    this.#db
      .prepare<[string, AccessMode, number]>(`
        INSERT INTO project_policies (project_key, access_mode, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(project_key) DO UPDATE SET
          access_mode = excluded.access_mode,
          updated_at = excluded.updated_at
      `)
      .run(input.projectKey, input.accessMode, updatedAt);
    return { projectKey: input.projectKey, accessMode: input.accessMode, updatedAt };
  }

  findProjectPolicy(projectKey: string): ProjectPolicy | null {
    const row = this.#db
      .prepare<[string], { project_key: string; access_mode: AccessMode; updated_at: number }>(`
        SELECT project_key, access_mode, updated_at
        FROM project_policies
        WHERE project_key = ?
      `)
      .get(projectKey);
    return row === undefined
      ? null
      : { projectKey: row.project_key, accessMode: row.access_mode, updatedAt: row.updated_at };
  }

  saveThreadModelPreference(input: ThreadModelPreferenceInput): ThreadModelPreference {
    if (input.threadId.trim() === "" || input.model.trim() === "") throw new Error("Thread model preference requires a thread and model");
    if (input.reasoningEffort !== undefined && input.reasoningEffort !== null && input.reasoningEffort.trim() === "") throw new Error("Reasoning effort must be non-empty");
    if (input.serviceTier !== undefined && input.serviceTier !== null && input.serviceTier.trim() === "") throw new Error("Service tier must be non-empty");
    if (input.processDisplayMode !== undefined && !["off", "compact", "detailed"].includes(input.processDisplayMode)) throw new Error("Process display mode is invalid");
    if (input.inputMode !== undefined && input.inputMode !== "queue" && input.inputMode !== "steer") throw new Error("Input mode is invalid");
    const updatedAt = input.updatedAt ?? Date.now();
    const reasoningEffort = input.reasoningEffort ?? null;
    const serviceTier = input.serviceTier ?? null;
    const processDisplayMode = input.processDisplayMode ?? this.findThreadModelPreference(input.threadId)?.processDisplayMode ?? "compact";
    const inputMode = input.inputMode ?? this.findThreadModelPreference(input.threadId)?.inputMode ?? "queue";
    this.#db.prepare<[string, string, string | null, string | null, ProcessDisplayMode, string, number]>(`
      INSERT INTO thread_preferences (thread_id, model, reasoning_effort, service_tier, process_display_mode, input_mode, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        model = excluded.model,
        reasoning_effort = excluded.reasoning_effort,
        service_tier = excluded.service_tier,
        process_display_mode = excluded.process_display_mode,
        input_mode = excluded.input_mode,
        updated_at = excluded.updated_at
    `).run(input.threadId, input.model, reasoningEffort, serviceTier, processDisplayMode, inputMode, updatedAt);
    return { threadId: input.threadId, model: input.model, reasoningEffort, serviceTier, processDisplayMode, inputMode, updatedAt };
  }

  findThreadModelPreference(threadId: string): ThreadModelPreference | null {
    const row = this.#db.prepare<[string], { thread_id: string; model: string; reasoning_effort: string | null; service_tier: string | null; process_display_mode: string; input_mode: "queue" | "steer"; updated_at: number }>(`
      SELECT thread_id, model, reasoning_effort, service_tier, process_display_mode, input_mode, updated_at FROM thread_preferences WHERE thread_id = ?
    `).get(threadId);
    return row === undefined ? null : {
      threadId: row.thread_id,
      model: row.model,
      reasoningEffort: row.reasoning_effort,
      serviceTier: row.service_tier,
      processDisplayMode: row.process_display_mode === "off" || row.process_display_mode === "detailed" ? row.process_display_mode : "compact",
      inputMode: row.input_mode,
      updatedAt: row.updated_at,
    };
  }

  saveApprovalRule(input: ApprovalRuleInput): ApprovalRule {
    const createdAt = input.createdAt ?? Date.now();
    this.#db
      .prepare<[string, string, string, string, string, number]>(`
        INSERT INTO approval_rules (project_ref, fingerprint, decision, protocol_method, decision_family, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_ref, fingerprint) DO UPDATE SET
          decision = excluded.decision,
          protocol_method = excluded.protocol_method,
          decision_family = excluded.decision_family,
          created_at = excluded.created_at
      `)
      .run(input.projectRef, input.fingerprint, input.decision, input.protocolMethod, input.decisionFamily, createdAt);
    return { projectRef: input.projectRef, fingerprint: input.fingerprint, decision: input.decision, protocolMethod: input.protocolMethod, decisionFamily: input.decisionFamily, createdAt };
  }

  findApprovalRule(
    projectRef: string,
    fingerprint: string,
    protocolMethod?: string,
    decisionFamily?: string,
  ): ApprovalRule | null {
    const row = this.#db
      .prepare<[string, string, string | null, string | null], { project_ref: string; fingerprint: string; decision: string; protocol_method: string; decision_family: string; created_at: number }>(`
        SELECT project_ref, fingerprint, decision, protocol_method, decision_family, created_at
        FROM approval_rules
        WHERE project_ref = ? AND fingerprint = ?
          AND protocol_method = COALESCE(?, protocol_method)
          AND decision_family = COALESCE(?, decision_family)
      `)
      .get(projectRef, fingerprint, protocolMethod ?? null, decisionFamily ?? null);
    return row === undefined
      ? null
      : { projectRef: row.project_ref, fingerprint: row.fingerprint, decision: row.decision, protocolMethod: row.protocol_method, decisionFamily: row.decision_family, createdAt: row.created_at };
  }

  /** Replaces any prior generation for a project in one SQLite transaction. */
  createLatestProjectModeChallenge(input: ProjectModeChallengeInput): void {
    this.#db.transaction((value: ProjectModeChallengeInput) => {
      this.#db.prepare<[string]>(`UPDATE project_mode_challenges SET state = 'revoked' WHERE project_ref = ? AND state = 'pending'`).run(value.projectRef);
      this.#db.prepare<[string, string, string, string, string, string, string, AccessMode, number]>(`
        INSERT INTO project_mode_challenges (
          project_ref, challenge_id, nonce, project_key, thread_id, chat_id, owner_open_id, base_mode, expires_at, state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        ON CONFLICT(project_ref) DO UPDATE SET
          challenge_id = excluded.challenge_id, nonce = excluded.nonce, project_key = excluded.project_key,
          thread_id = excluded.thread_id, chat_id = excluded.chat_id, owner_open_id = excluded.owner_open_id,
          base_mode = excluded.base_mode, expires_at = excluded.expires_at, state = 'pending'
      `).run(value.projectRef, value.challengeId, value.nonce, value.projectKey, value.threadId, value.chatId, value.ownerOpenId, value.baseMode, value.expiresAt);
    }).immediate(input);
  }

  /**
   * Atomically confirms the latest challenge and mode/mapping identity before
   * saving full access. A failed predicate leaves the row non-authorizing.
   */
  consumeLatestChallengeAndCompareSetPolicy(input: ConsumeProjectModeChallengeInput): boolean {
    return this.#db.transaction((value: ConsumeProjectModeChallengeInput) => {
      const challenge = this.#db.prepare<[string, string, string, string, string, string, string, AccessMode, number], { project_ref: string }>(`
        SELECT project_ref FROM project_mode_challenges
        WHERE project_ref = ? AND challenge_id = ? AND nonce = ? AND project_key = ? AND thread_id = ? AND chat_id = ?
          AND owner_open_id = ? AND base_mode = ? AND expires_at > ? AND state = 'pending'
      `).get(value.projectRef, value.challengeId, value.nonce, value.projectKey, value.threadId, value.chatId, value.ownerOpenId, value.baseMode, value.now);
      if (challenge === undefined) return false;
      const mapping = this.#db.prepare<[string, string, string], { chat_id: string }>(`
        SELECT chats.chat_id FROM chats JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.thread_id = ? AND chats.chat_id = ? AND chats.state = 'active' AND threads.project_key = ?
      `).get(value.threadId, value.chatId, value.projectKey);
      if (mapping === undefined) return false;
      const policy = this.#db.prepare<[string, AccessMode], { project_key: string }>(`
        SELECT project_key FROM project_policies WHERE project_key = ? AND access_mode = ?
      `).get(value.projectKey, value.baseMode);
      if (policy === undefined) return false;
      const consumed = this.#db.prepare<[string, string]>(`
        UPDATE project_mode_challenges SET state = 'consumed'
        WHERE project_ref = ? AND challenge_id = ? AND state = 'pending'
      `).run(value.projectRef, value.challengeId);
      if (consumed.changes !== 1) return false;
      const saved = this.#db.prepare<[AccessMode, number, string, AccessMode]>(`
        UPDATE project_policies SET access_mode = ?, updated_at = ? WHERE project_key = ? AND access_mode = ?
      `).run(value.targetMode, value.now, value.projectKey, value.baseMode);
      return saved.changes === 1;
    }).immediate(input);
  }

  revokeLatestProjectModeChallenge(projectRef: string): void {
    this.#db.prepare<[string]>(`UPDATE project_mode_challenges SET state = 'revoked' WHERE project_ref = ? AND state = 'pending'`).run(projectRef);
  }

  appendAuditEvent(input: AuditEventInput): AuditEvent {
    const createdAt = input.createdAt ?? Date.now();
    const projectKey = input.projectKey ?? null;
    const threadId = input.threadId ?? null;
    const chatId = input.chatId ?? null;
    const details = input.details ?? {};
    const result = this.#db
      .prepare<[string, string | null, string | null, string | null, string, number]>(`
        INSERT INTO audit_events (
          kind, project_key, thread_id, chat_id, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(input.kind, projectKey, threadId, chatId, JSON.stringify(details), createdAt);
    return {
      id: Number(result.lastInsertRowid),
      kind: input.kind,
      projectKey,
      threadId,
      chatId,
      details,
      createdAt,
    };
  }
}
