import Database from "better-sqlite3";

import type { AccessMode } from "../contracts.js";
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
}

export type ActiveThreadChatMapping = ThreadChatBinding;

export interface OutboundIntentInput {
  idempotencyKey: string;
  kind: string;
  payload: unknown;
  createdAt?: number;
}

export interface OutboundIntent {
  idempotencyKey: string;
  kind: string;
  payload: unknown;
  state: "pending" | "completed";
  result: unknown | null;
  createdAt: number;
  completedAt: number | null;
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
  state: "pending" | "completed";
  result_json: string | null;
  created_at: number;
  completed_at: number | null;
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

  bindThreadChat(input: ThreadChatBinding): void {
    const bind = this.#db.transaction((binding: ThreadChatBinding) => {
      this.#db
        .prepare<[string, string, number]>(`
          INSERT INTO threads (thread_id, project_key, last_observed_at)
          VALUES (?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET
            project_key = excluded.project_key,
            last_observed_at = excluded.last_observed_at
        `)
        .run(binding.threadId, binding.projectKey, Date.now());

      this.#db
        .prepare<[string, string]>(`
          INSERT INTO chats (chat_id, thread_id, state)
          VALUES (?, ?, 'active')
          ON CONFLICT(chat_id, thread_id) DO UPDATE SET
            state = excluded.state
        `)
        .run(binding.chatId, binding.threadId);
    });
    bind(input);
  }

  findActiveThreadByChatId(chatId: string): ActiveThreadChatMapping | null {
    const row = this.#db
      .prepare<[string], { thread_id: string; chat_id: string; project_key: string }>(`
        SELECT chats.thread_id, chats.chat_id, threads.project_key
        FROM chats
        INNER JOIN threads ON threads.thread_id = chats.thread_id
        WHERE chats.chat_id = ? AND chats.state = 'active'
      `)
      .get(chatId);
    return row === undefined
      ? null
      : { threadId: row.thread_id, chatId: row.chat_id, projectKey: row.project_key };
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

  completeOutboundIntent(idempotencyKey: string, result: unknown = null, completedAt = Date.now()): OutboundIntent {
    const complete = this.#db.transaction(() => {
      this.#db
        .prepare<[string, number, string]>(`
          UPDATE outbound_intents
          SET state = 'completed', result_json = ?, completed_at = ?
          WHERE idempotency_key = ? AND state = 'pending'
        `)
        .run(JSON.stringify(result), completedAt, idempotencyKey);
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

  enqueueInput(input: PendingInput): void {
    this.#queue.enqueue(input);
  }

  claimNextInput(threadId: string): PendingInput | null {
    return this.#queue.claimNext(threadId);
  }

  claimStopHookDelivery(input: StopHookDeliveryInput): StopHookDeliveryResult {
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
