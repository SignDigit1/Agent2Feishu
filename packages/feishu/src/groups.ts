import { createHash, randomUUID } from "node:crypto";

import { expectedChatName } from "@codex-feishu/core/naming";
import type { ChatRenameOperation, OutboundIntent, SyncStore, ThreadChatMapping } from "@codex-feishu/core/store";
import type { Client } from "@larksuiteoapi/node-sdk";

import { projectAvatarIdentity, projectAvatarPng, type AgentAvatarBadge } from "./project-avatar.js";

export { projectAvatarIdentity } from "./project-avatar.js";

const CREATE_RECONCILIATION_WINDOW_MS = 60_000;
const CREATE_ATTEMPT_LEASE_MS = 15_000;
const CREATE_ATTEMPT_HEARTBEAT_MS = 5_000;
const CHAT_MUTATION_LEASE_MS = 15_000;
const CHAT_MUTATION_HEARTBEAT_MS = 5_000;
const CHAT_MUTATION_POLL_MS = 100;
const CHAT_MUTATION_RECOVERY_GRACE_MS = 1_000;
const CHAT_MUTATION_RECOVERY_READS = 3;
const DEFAULT_API_CALL_TIMEOUT_MS = 10_000;
const NAME_DEBOUNCE_MS = 5_000;
const MAX_SEARCH_PAGES = 20;
const PROJECT_DESCRIPTION_PREFIX = "项目：";
const PROJECT_DESCRIPTION_RETRY_MS = 5 * 60_000;

export interface ThreadGroupSummary {
  threadId: string;
  projectKey: string;
  project: string | null;
  thread: string;
  archived: boolean;
}

export interface FeishuGroupApi {
  createChat(input: { name: string; description: string; memberOpenIds: string[]; uuid: string }): Promise<{ chatId: string }>;
  searchBotChats(input: { exactName: string }): Promise<Array<{ chatId: string; name: string }>>;
  getChat(input: { chatId: string }): Promise<{ name: string; description: string }>;
  updateChat(input: { chatId: string; name: string }): Promise<void>;
  updateChatDescription(input: { chatId: string; description: string }): Promise<void>;
  uploadChatAvatar(input: { image: Buffer }): Promise<{ imageKey: string }>;
  updateChatAvatar(input: { chatId: string; imageKey: string }): Promise<void>;
}

export type NameReconcileResult = "updated" | "unchanged" | "frozen" | "inactive" | "unmapped";
type InternalNameReconcileResult = NameReconcileResult | "superseded";

export class GroupCreationNeedsConfirmationError extends Error {
  readonly code = "needs_confirmation";

  constructor(readonly threadId: string) {
    super(`Group creation for thread ${threadId} needs confirmation`);
    this.name = "GroupCreationNeedsConfirmationError";
  }
}

export class GroupCreationInProgressError extends Error {
  readonly code = "in_progress";

  constructor(readonly threadId: string) {
    super(`Group creation for thread ${threadId} is in progress`);
    this.name = "GroupCreationInProgressError";
  }
}

export class FeishuApiError extends Error {
  constructor(
    readonly operation: string,
    readonly code: number,
    message: string,
  ) {
    super(`${operation} failed (${code}): ${message}`);
    this.name = "FeishuApiError";
  }
}

export class FeishuApiResponseError extends Error {
  constructor(
    readonly operation: string,
    message: string,
  ) {
    super(`${operation} returned an invalid response: ${message}`);
    this.name = "FeishuApiResponseError";
  }
}

export class FeishuApiTimeoutError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
  ) {
    super(`${operation} timed out after ${timeoutMs}ms`);
    this.name = "FeishuApiTimeoutError";
  }
}

export class ChatMutationRecoveryError extends Error {
  readonly code = "chat_mutation_ambiguous";

  constructor(
    readonly chatId: string,
    readonly generation: number,
    readonly expectedName: string,
    readonly observedNames: readonly string[],
    options?: ErrorOptions,
  ) {
    super(`Rename operation ${generation} for chat ${chatId} has an ambiguous remote outcome`, options);
    this.name = "ChatMutationRecoveryError";
  }
}

interface CreateIntentPayload {
  threadId: string;
  expectedName: string;
  uuid: string;
}

interface RenameWaiter {
  resolve: (result: NameReconcileResult) => void;
  reject: (error: unknown) => void;
}

interface RenameJob {
  chatId: string;
  version: number;
  summary: ThreadGroupSummary;
  waiters: RenameWaiter[];
  timer: ReturnType<typeof setTimeout> | undefined;
  running: boolean;
  ready: boolean;
  freezeRequested: boolean;
  settledWaiters: Array<() => void>;
}

export interface FeishuGroupTimers {
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
  setTimeout?(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout?(handle: ReturnType<typeof setTimeout>): void;
}

interface FeishuGroupsOptions {
  store: SyncStore;
  api: FeishuGroupApi;
  ownerOpenId: string;
  muteChat?(chatId: string): Promise<void>;
  updateChatDescriptionAsUser?(chatId: string, description: string): Promise<void>;
  warn?(message: string): void;
  now?: () => number;
  ownerToken?: string;
  timers?: FeishuGroupTimers;
  apiCallTimeoutMs?: number;
  projectDescriptionApiIntervalMs?: number;
  chatNamePrefix?: string | null;
  agentBadge?: AgentAvatarBadge | null;
}

function unrefTimer(handle: unknown): void {
  if (isRecord(handle) && typeof handle.unref === "function") handle.unref();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function chatUuid(threadId: string): string {
  return createHash("sha256").update(`chat:${threadId}`).digest("hex").slice(0, 50);
}

function errorProperty(error: unknown, key: string): unknown {
  return isRecord(error) ? error[key] : undefined;
}

function nestedErrorProperty(error: unknown, path: string[]): unknown {
  let current: unknown = error;
  for (const key of path) current = errorProperty(current, key);
  return current;
}

function isAmbiguousMutationError(error: unknown): boolean {
  const code = errorProperty(error, "code");
  const name = errorProperty(error, "name");
  const axiosWithoutResponse =
    errorProperty(error, "isAxiosError") === true && errorProperty(error, "response") === undefined;
  return (
    code === "ECONNABORTED" ||
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    name === "AbortError" ||
    name === "TimeoutError" ||
    axiosWithoutResponse
  );
}

function isChatNotFoundError(error: unknown): boolean {
  const status = errorProperty(error, "status") ?? nestedErrorProperty(error, ["response", "status"]);
  const code = errorProperty(error, "code") ?? nestedErrorProperty(error, ["response", "data", "code"]);
  return status === 404 || code === 230001 || code === 230002;
}

function completedChatId(intent: OutboundIntent): string | null {
  if (intent.state !== "completed" || !isRecord(intent.result)) return null;
  const chatId = intent.result.chatId;
  return typeof chatId === "string" && chatId.length > 0 ? chatId : null;
}

function parseCreateIntentPayload(intent: OutboundIntent, threadId: string): CreateIntentPayload | null {
  if (!isRecord(intent.payload)) return null;
  const payload = intent.payload;
  if (
    payload.threadId !== threadId ||
    typeof payload.expectedName !== "string" ||
    payload.expectedName.length === 0 ||
    typeof payload.uuid !== "string" ||
    payload.uuid !== chatUuid(threadId)
  ) {
    return null;
  }
  return { threadId, expectedName: payload.expectedName, uuid: payload.uuid };
}

function expectedName(summary: ThreadGroupSummary, prefix?: string | null): string {
  return expectedChatName({
    project: summary.project,
    thread: summary.thread,
    archived: summary.archived,
    ...(prefix ? { prefix } : {}),
  });
}

function initialProjectDescription(project: string | null): string {
  const normalized = project?.trim() || null;
  return normalized === null ? "" : `${PROJECT_DESCRIPTION_PREFIX}${normalized}`;
}

function expectedProjectDescription(project: string | null, current: string): string {
  const preserved = current
    .split(/\r?\n/u)
    .filter((line) => !line.startsWith(PROJECT_DESCRIPTION_PREFIX))
    .join("\n")
    .trim();
  return [initialProjectDescription(project), preserved].filter((part) => part.length > 0).join("\n");
}

function projectDescriptionIntentKey(summary: ThreadGroupSummary, chatId: string): string {
  const chatRef = createHash("sha256").update(chatId).digest("hex");
  const projectRef = createHash("sha256").update(projectAvatarIdentity(summary.project)).digest("hex");
  return `project-description-sync-v2:${chatRef}:${projectRef}`;
}

function projectDescriptionRetryAfter(intent: OutboundIntent | null): number | null {
  if (intent?.state !== "completed" || !isRecord(intent.result)) return null;
  return typeof intent.result.retryAfter === "number" && Number.isFinite(intent.result.retryAfter)
    ? intent.result.retryAfter
    : null;
}

function projectDescriptionIsSynced(intent: OutboundIntent | null): boolean {
  return intent?.state === "completed" && isRecord(intent.result) && intent.result.outcome === "synced";
}

function feishuErrorCode(error: unknown): string | null {
  const code = nestedErrorProperty(error, ["response", "data", "code"]) ?? errorProperty(error, "code");
  return typeof code === "number" || typeof code === "string" ? String(code) : null;
}

function createIntentKey(summary: ThreadGroupSummary, mapping: ThreadChatMapping | null): string {
  return mapping?.state === "inactive"
    ? `create-chat:${summary.threadId}:replacement:${mapping.chatId}`
    : `create-chat:${summary.threadId}:initial`;
}

export class FeishuGroups {
  readonly #store: SyncStore;
  readonly #api: FeishuGroupApi;
  readonly #ownerOpenId: string;
  readonly #now: () => number;
  readonly #ownerToken: string;
  readonly #timers: FeishuGroupTimers;
  readonly #apiCallTimeoutMs: number;
  readonly #projectDescriptionApiIntervalMs: number;
  readonly #chatNamePrefix: string | null;
  readonly #agentBadge: AgentAvatarBadge | null;
  readonly #muteChat: ((chatId: string) => Promise<void>) | undefined;
  readonly #updateChatDescriptionAsUser: ((chatId: string, description: string) => Promise<void>) | undefined;
  readonly #warn: ((message: string) => void) | undefined;
  readonly #pendingMuteChats = new Set<string>();
  readonly #muteInFlight = new Map<string, Promise<void>>();
  readonly #creates = new Map<string, Promise<{ chatId: string }>>();
  readonly #renames = new Map<string, RenameJob>();
  readonly #avatarSyncs = new Map<string, Promise<void>>();
  readonly #avatarUploads = new Map<string, Promise<{ projectKey: string; imageKey: string }>>();
  readonly #descriptionSyncs = new Map<string, Promise<void>>();
  #descriptionApiTail: Promise<void> = Promise.resolve();
  #descriptionLastApiCallAt = 0;

  constructor(options: FeishuGroupsOptions) {
    this.#store = options.store;
    this.#api = options.api;
    this.#ownerOpenId = options.ownerOpenId;
    this.#muteChat = options.muteChat;
    this.#updateChatDescriptionAsUser = options.updateChatDescriptionAsUser;
    this.#warn = options.warn ?? ((message) => console.warn(message));
    this.#now = options.now ?? Date.now;
    this.#ownerToken = options.ownerToken ?? randomUUID();
    this.#timers = options.timers ?? { setInterval, clearInterval };
    this.#apiCallTimeoutMs = options.apiCallTimeoutMs ?? DEFAULT_API_CALL_TIMEOUT_MS;
    this.#projectDescriptionApiIntervalMs = options.projectDescriptionApiIntervalMs ?? 0;
    this.#chatNamePrefix = options.chatNamePrefix?.trim() || null;
    this.#agentBadge = options.agentBadge ?? null;
    if (!Number.isFinite(this.#apiCallTimeoutMs) || this.#apiCallTimeoutMs <= 0) {
      throw new RangeError("apiCallTimeoutMs must be a positive finite number");
    }
    if (!Number.isFinite(this.#projectDescriptionApiIntervalMs) || this.#projectDescriptionApiIntervalMs < 0) {
      throw new RangeError("projectDescriptionApiIntervalMs must be a non-negative finite number");
    }
  }

  ensureChatForFirstReply(summary: ThreadGroupSummary): Promise<{ chatId: string }> {
    const existing = this.#creates.get(summary.threadId);
    if (existing !== undefined) return existing;
    const creation = this.#ensureChatForFirstReply(summary).finally(() => {
      if (this.#creates.get(summary.threadId) === creation) this.#creates.delete(summary.threadId);
    });
    this.#creates.set(summary.threadId, creation);
    return creation;
  }

  async #ensureChatForFirstReply(summary: ThreadGroupSummary): Promise<{ chatId: string }> {
    const mapping = this.#store.findThreadChatMapping(summary.threadId);
    if (mapping?.state === "active") {
      await this.#ensureMuted(mapping.chatId, false);
      await this.#syncProjectAvatar(summary, mapping.chatId);
      await this.#syncProjectDescription(summary, mapping.chatId);
      return { chatId: mapping.chatId };
    }
    if (mapping?.state === "frozen") return { chatId: mapping.chatId };

    const now = this.#now();
    const intentKey = createIntentKey(summary, mapping);
    const desiredName = expectedName(summary, this.#chatNamePrefix);
    const claim = this.#store.claimOutboundIntentAttempt({
      intent: {
        idempotencyKey: intentKey,
        kind: "create-chat",
        payload: { threadId: summary.threadId, expectedName: desiredName, uuid: chatUuid(summary.threadId) },
        createdAt: now,
      },
      ownerToken: this.#ownerToken,
      now,
      leaseExpiresAt: now + CREATE_ATTEMPT_LEASE_MS,
    });
    const intent = claim.intent;
    if (intent.state === "needs_confirmation") throw new GroupCreationNeedsConfirmationError(summary.threadId);
    const payload = parseCreateIntentPayload(intent, summary.threadId);
    if (payload === null) {
      if (intent.state === "pending" && claim.acquired) {
        const confirmation = this.#store.markOutboundIntentAttemptNeedsConfirmation(
          intent.idempotencyKey,
          this.#ownerToken,
        );
        if (!confirmation.marked && confirmation.intent.state === "pending") {
          throw new GroupCreationInProgressError(summary.threadId);
        }
      }
      throw new GroupCreationNeedsConfirmationError(summary.threadId);
    }
    if (intent.state === "completed") {
      const chatId = completedChatId(intent);
      if (chatId === null) throw new Error(`Completed group intent ${intentKey} has no chat ID`);
      return this.#finalizeCreateResult(summary, intentKey, payload, chatId);
    }
    if (!claim.acquired) throw new GroupCreationInProgressError(summary.threadId);
    if (!claim.isNew) {
      return this.#withAttemptHeartbeat(intent.idempotencyKey, () =>
        this.#reconcilePendingCreation(summary, intent, payload),
      );
    }

    return this.#withAttemptHeartbeat(intent.idempotencyKey, async () => {
      let created: { chatId: string };
      try {
        created = await this.#withApiDeadline("createChat", () =>
          this.#api.createChat({
            name: payload.expectedName,
            description: initialProjectDescription(summary.project),
            memberOpenIds: [this.#ownerOpenId],
            uuid: payload.uuid,
          }),
        );
      } catch (error) {
        if (isAmbiguousMutationError(error)) return this.#reconcilePendingCreation(summary, intent, payload);
        this.#store.resetOutboundIntentAttempt(intent.idempotencyKey, this.#ownerToken);
        throw error;
      }
      return this.#finalizeCreateResult(summary, intentKey, payload, created.chatId);
    });
  }

  async #withAttemptHeartbeat<T>(idempotencyKey: string, operation: () => Promise<T>): Promise<T> {
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      heartbeat = this.#timers.setInterval(() => {
        try {
          this.#store.renewOutboundIntentAttempt(
            idempotencyKey,
            this.#ownerToken,
            this.#now() + CREATE_ATTEMPT_LEASE_MS,
          );
        } catch {
          // The UUID-fenced finalizer, not the heartbeat, is the correctness boundary.
        }
      }, CREATE_ATTEMPT_HEARTBEAT_MS);
      unrefTimer(heartbeat);
    } catch {
      // Timer setup failure degrades to UUID-fenced late finalization.
    }
    try {
      return await operation();
    } finally {
      if (heartbeat !== undefined) {
        try {
          this.#timers.clearInterval(heartbeat);
        } catch {
          // Cleanup failure cannot change the operation result; future renewals are owner-CAS fenced.
        }
      }
    }
  }

  async #withApiDeadline<T>(operation: string, call: () => Promise<T>): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = this.#scheduleTimeout(() => {
        reject(new FeishuApiTimeoutError(operation, this.#apiCallTimeoutMs));
      }, this.#apiCallTimeoutMs);
    });
    try {
      return await Promise.race([Promise.resolve().then(call), deadline]);
    } finally {
      if (timeout !== undefined) this.#clearScheduledTimeout(timeout);
    }
  }

  #scheduleTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout> {
    const handle =
      this.#timers.setTimeout === undefined
        ? setTimeout(callback, milliseconds)
        : this.#timers.setTimeout(callback, milliseconds);
    unrefTimer(handle);
    return handle;
  }

  #clearScheduledTimeout(handle: ReturnType<typeof setTimeout>): void {
    if (this.#timers.clearTimeout === undefined) clearTimeout(handle);
    else this.#timers.clearTimeout(handle);
  }

  #sleep(milliseconds: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#scheduleTimeout(resolve, milliseconds);
    });
  }

  async #reconcilePendingCreation(
    summary: ThreadGroupSummary,
    intent: OutboundIntent,
    payload: CreateIntentPayload,
  ): Promise<{ chatId: string }> {
    const age = this.#now() - intent.createdAt;
    if (age >= 0 && age <= CREATE_RECONCILIATION_WINDOW_MS) {
      const visible = await this.#withApiDeadline("searchBotChats", () =>
        this.#api.searchBotChats({ exactName: payload.expectedName }),
      );
      const exact = visible.filter((chat) => chat.name === payload.expectedName && chat.chatId.length > 0);
      if (exact.length === 1) {
        return this.#finalizeCreateResult(summary, intent.idempotencyKey, payload, exact[0]!.chatId);
      }
      this.#store.releaseOutboundIntentAttempt(intent.idempotencyKey, this.#ownerToken);
      const current = this.#store.findOutboundIntent(intent.idempotencyKey);
      if (current?.state === "completed") {
        const chatId = completedChatId(current);
        if (chatId !== null) return this.#finalizeCreateResult(summary, intent.idempotencyKey, payload, chatId);
      }
      throw new GroupCreationInProgressError(summary.threadId);
    }
    const confirmation = this.#store.markOutboundIntentAttemptNeedsConfirmation(intent.idempotencyKey, this.#ownerToken);
    if (confirmation.marked || confirmation.intent.state === "needs_confirmation") {
      throw new GroupCreationNeedsConfirmationError(summary.threadId);
    }
    if (confirmation.intent.state === "completed") {
      const chatId = completedChatId(confirmation.intent);
      if (chatId !== null) {
        return this.#finalizeCreateResult(summary, intent.idempotencyKey, payload, chatId);
      }
    }
    throw new GroupCreationInProgressError(summary.threadId);
  }

  async #finalizeCreateResult(
    summary: ThreadGroupSummary,
    intentKey: string,
    payload: CreateIntentPayload,
    chatId: string,
  ): Promise<{ chatId: string }> {
    const finalized = this.#store.finalizeChatCreationResult({
      idempotencyKey: intentKey,
      expectedUuid: payload.uuid,
      threadId: summary.threadId,
      projectKey: summary.projectKey,
      cwd: summary.projectKey,
      expectedName: payload.expectedName,
      chatId,
      completedAt: this.#now(),
    });
    if (finalized.status === "mapped") {
      await this.#ensureMuted(chatId, true);
      await this.#syncProjectAvatar(summary, chatId);
      this.#recordProjectDescriptionResult(summary, chatId, { outcome: "synced" });
      return { chatId };
    }
    if (finalized.mapping?.state === "active") {
      await this.#ensureMuted(finalized.mapping.chatId, true);
      await this.#syncProjectAvatar(summary, finalized.mapping.chatId);
      await this.#syncProjectDescription(summary, finalized.mapping.chatId);
      return { chatId: finalized.mapping.chatId };
    }
    throw new GroupCreationNeedsConfirmationError(summary.threadId);
  }

  async #ensureMuted(chatId: string, newlyCreated: boolean): Promise<void> {
    if (this.#muteChat === undefined) return;
    if (newlyCreated) this.#pendingMuteChats.add(chatId);
    if (!this.#pendingMuteChats.has(chatId)) return;
    const existing = this.#muteInFlight.get(chatId);
    if (existing !== undefined) return existing;
    const muting = this.#muteChat(chatId)
      .then(() => { this.#pendingMuteChats.delete(chatId); })
      .catch(() => { this.#warn?.("Unable to mute the Feishu task chat; message delivery continues"); })
      .finally(() => {
        if (this.#muteInFlight.get(chatId) === muting) this.#muteInFlight.delete(chatId);
      });
    this.#muteInFlight.set(chatId, muting);
    return muting;
  }

  async #syncProjectAvatar(summary: ThreadGroupSummary, chatId: string): Promise<void> {
    const predecessor = this.#avatarSyncs.get(chatId) ?? Promise.resolve();
    const sync = predecessor
      .catch(() => undefined)
      .then(() => this.#applyProjectAvatar(summary, chatId))
      .catch((error: unknown) => {
        const detail = error instanceof Error ? `: ${error.message}` : "";
        this.#warn?.(`Unable to synchronize the Feishu project avatar${detail}`);
      })
      .finally(() => {
        if (this.#avatarSyncs.get(chatId) === sync) this.#avatarSyncs.delete(chatId);
      });
    this.#avatarSyncs.set(chatId, sync);
    await sync;
  }

  async #applyProjectAvatar(summary: ThreadGroupSummary, chatId: string): Promise<void> {
    const projectKey = projectAvatarIdentity(summary.project, this.#agentBadge);
    const current = this.#store.findChatProjectAvatar(chatId);
    if (current?.projectKey === projectKey) return;
    const avatar = await this.#ensureProjectAvatar(projectKey, summary.project);
    await this.#withApiDeadline("updateChatAvatar", () =>
      this.#api.updateChatAvatar({ chatId, imageKey: avatar.imageKey }),
    );
    this.#store.setChatProjectAvatar({ chatId, projectKey, imageKey: avatar.imageKey });
  }

  async #ensureProjectAvatar(projectKey: string, project: string | null): Promise<{ projectKey: string; imageKey: string }> {
    const known = this.#store.findProjectGroupAvatar(projectKey);
    if (known !== null) return known;
    const existing = this.#avatarUploads.get(projectKey);
    if (existing !== undefined) return existing;
    const upload = this.#withApiDeadline("uploadChatAvatar", async () =>
      this.#api.uploadChatAvatar({ image: await projectAvatarPng(project, this.#agentBadge) }),
    ).then((result) => {
      const avatar = { projectKey, imageKey: result.imageKey };
      this.#store.setProjectGroupAvatar(avatar);
      return avatar;
    }).finally(() => {
      if (this.#avatarUploads.get(projectKey) === upload) this.#avatarUploads.delete(projectKey);
    });
    this.#avatarUploads.set(projectKey, upload);
    return upload;
  }

  async #syncProjectDescription(summary: ThreadGroupSummary, chatId: string): Promise<void> {
    const intentKey = projectDescriptionIntentKey(summary, chatId);
    const predecessor = this.#descriptionSyncs.get(chatId) ?? Promise.resolve();
    const sync = predecessor
      .catch(() => undefined)
      .then(async () => {
        const intent = this.#store.findOutboundIntent(intentKey);
        if (projectDescriptionIsSynced(intent)) return;
        const retryAfter = projectDescriptionRetryAfter(intent);
        if (retryAfter !== null && retryAfter > this.#now()) return;
        const chat = await this.#withProjectDescriptionApiLimit(() =>
          this.#withApiDeadline("getChat", () => this.#api.getChat({ chatId })),
        );
        const description = expectedProjectDescription(summary.project, chat.description);
        if (description === chat.description) {
          this.#recordProjectDescriptionResult(summary, chatId, { outcome: "synced" });
          return;
        }
        try {
          await this.#withProjectDescriptionApiLimit(() =>
            this.#withApiDeadline("updateChatDescription", () =>
              this.#api.updateChatDescription({ chatId, description }),
            ),
          );
        } catch (appError: unknown) {
          if (this.#updateChatDescriptionAsUser === undefined) throw appError;
          try {
            await this.#withProjectDescriptionApiLimit(() =>
              this.#withApiDeadline("updateChatDescriptionAsUser", () =>
                this.#updateChatDescriptionAsUser!(chatId, description),
              ),
            );
          } catch (userError: unknown) {
            const error = new Error("Both Feishu identities rejected the group description update");
            Object.assign(error, { code: feishuErrorCode(userError) ?? feishuErrorCode(appError) });
            throw error;
          }
        }
        this.#recordProjectDescriptionResult(summary, chatId, { outcome: "synced" });
      })
      .catch((error: unknown) => {
        const now = this.#now();
        this.#recordProjectDescriptionResult(summary, chatId, {
          outcome: "failed",
          retryAfter: now + PROJECT_DESCRIPTION_RETRY_MS,
        });
        const code = feishuErrorCode(error);
        this.#warn?.(`Unable to synchronize the Feishu project description${code === null ? "" : ` (code ${code})`}`);
      })
      .finally(() => {
        if (this.#descriptionSyncs.get(chatId) === sync) this.#descriptionSyncs.delete(chatId);
      });
    this.#descriptionSyncs.set(chatId, sync);
    await sync;
  }

  #recordProjectDescriptionResult(
    summary: ThreadGroupSummary,
    chatId: string,
    result: { outcome: "synced" } | { outcome: "failed"; retryAfter: number },
  ): void {
    const now = this.#now();
    const intentKey = projectDescriptionIntentKey(summary, chatId);
    this.#store.recordOutboundIntent({
      idempotencyKey: intentKey,
      kind: "project-description-sync-v2",
      payload: { schemaVersion: 1 },
      createdAt: now,
    });
    this.#store.setOutboundIntentResult(intentKey, result, now);
  }

  async #withProjectDescriptionApiLimit<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#descriptionApiTail.catch(() => undefined).then(async () => {
      const waitMs = Math.max(
        0,
        this.#descriptionLastApiCallAt + this.#projectDescriptionApiIntervalMs - this.#now(),
      );
      if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
      this.#descriptionLastApiCallAt = this.#now();
      return operation();
    });
    this.#descriptionApiTail = result.then(() => undefined, () => undefined);
    return result;
  }

  reconcileChatName(summary: ThreadGroupSummary): Promise<NameReconcileResult> {
    const mapping = this.#store.findThreadChatMapping(summary.threadId);
    if (mapping === null) return Promise.resolve("unmapped");
    if (mapping.state === "frozen") return Promise.resolve("frozen");
    if (mapping.state === "inactive") return Promise.resolve("inactive");

    return new Promise<NameReconcileResult>((resolve, reject) => {
      let job = this.#renames.get(summary.threadId);
      if (job === undefined) {
        job = {
          chatId: mapping.chatId,
          version: 0,
          summary,
          waiters: [],
          timer: undefined,
          running: false,
          ready: false,
          freezeRequested: false,
          settledWaiters: [],
        };
        this.#renames.set(summary.threadId, job);
      }
      if (job.chatId !== mapping.chatId) {
        this.#settleReplacedRenameJob(job, "inactive");
        job = {
          chatId: mapping.chatId,
          version: 0,
          summary,
          waiters: [],
          timer: undefined,
          running: false,
          ready: false,
          freezeRequested: false,
          settledWaiters: [],
        };
        this.#renames.set(summary.threadId, job);
      }
      if (job.freezeRequested) {
        job.waiters.push({ resolve, reject });
        return;
      }
      job.version += 1;
      job.summary = summary;
      job.waiters.push({ resolve, reject });
      job.ready = false;
      if (job.timer !== undefined) this.#clearScheduledTimeout(job.timer);
      const scheduledVersion = job.version;
      job.timer = this.#scheduleTimeout(() => {
        if (this.#renames.get(summary.threadId) !== job) return;
        job.timer = undefined;
        if (job.running) {
          job.ready = true;
          return;
        }
        void this.#flushRename(summary.threadId, job, scheduledVersion);
      }, NAME_DEBOUNCE_MS);
    });
  }

  async reconcileProjectAppearance(summary: ThreadGroupSummary): Promise<NameReconcileResult> {
    const mapping = this.#store.findThreadChatMapping(summary.threadId);
    if (mapping === null) return "unmapped";
    if (mapping.state === "frozen") return "frozen";
    if (mapping.state === "inactive") return "inactive";
    await this.#syncProjectAvatar(summary, mapping.chatId);
    await this.#syncProjectDescription(summary, mapping.chatId);
    return "unchanged";
  }

  async freezeChatMapping(chatId: string): Promise<boolean> {
    const mapping = this.#store.findChatMappingByChatId(chatId);
    if (mapping === null) {
      for (const [threadId, job] of this.#renames) {
        if (job.chatId !== chatId) continue;
        job.version += 1;
        job.freezeRequested = true;
        job.ready = false;
        if (job.timer !== undefined) this.#clearScheduledTimeout(job.timer);
        job.timer = undefined;
        if (job.running) await new Promise<void>((resolve) => job.settledWaiters.push(resolve));
        this.#settleFreezeRenameJob(threadId, chatId, job, "unmapped");
      }
      return false;
    }
    const job = this.#renames.get(mapping.threadId);
    if (job !== undefined && job.chatId === chatId) {
      job.version += 1;
      job.freezeRequested = true;
      job.ready = false;
      if (job.timer !== undefined) this.#clearScheduledTimeout(job.timer);
      job.timer = undefined;
      if (job.running) {
        await new Promise<void>((resolve) => job.settledWaiters.push(resolve));
      }
    }
    let acquired = false;
    try {
      acquired = await this.#acquireChatMutation(chatId, "freeze");
      if (!acquired) {
        const current = this.#store.findChatMappingByChatId(chatId);
        this.#settleFreezeRenameJob(
          mapping.threadId,
          chatId,
          job,
          current?.state === "frozen" ? "frozen" : "unmapped",
        );
        return current?.state === "frozen";
      }
      const frozen = this.#store.freezeChatMappingWithMutation(chatId, this.#ownerToken);
      this.#settleFreezeRenameJob(mapping.threadId, chatId, job, frozen === null ? "unmapped" : "frozen");
      return frozen !== null;
    } catch (error) {
      this.#settleFreezeRenameJob(mapping.threadId, chatId, job, "unmapped", error);
      throw error;
    } finally {
      if (acquired) this.#store.releaseChatMutation(chatId, this.#ownerToken);
    }
  }

  async #flushRename(threadId: string, job: RenameJob, version: number): Promise<void> {
    if (this.#renames.get(threadId) !== job || job.running || job.version !== version) return;
    job.running = true;
    let result: InternalNameReconcileResult | undefined;
    let failure: unknown;
    try {
      result = await this.#applyExpectedName(job.summary, version);
    } catch (error) {
      failure = error;
    } finally {
      job.running = false;
      if (this.#renames.get(threadId) !== job) {
        for (const resolve of job.settledWaiters.splice(0)) resolve();
        return;
      }
      if (job.freezeRequested) {
        for (const resolve of job.settledWaiters.splice(0)) resolve();
        return;
      }
      if (job.version === version && result !== "superseded") {
        this.#renames.delete(threadId);
        if (failure !== undefined) {
          for (const waiter of job.waiters) waiter.reject(failure);
        } else {
          for (const waiter of job.waiters) waiter.resolve(result ?? "unchanged");
        }
        return;
      }
      if (job.ready) {
        job.ready = false;
        void this.#flushRename(threadId, job, job.version);
      }
    }
  }

  async #applyExpectedName(summary: ThreadGroupSummary, version: number): Promise<InternalNameReconcileResult> {
    const mapping = this.#store.findThreadChatMapping(summary.threadId);
    if (mapping === null) return "unmapped";
    if (mapping.state === "frozen") return "frozen";
    if (mapping.state === "inactive") return "inactive";
    const name = expectedName(summary, this.#chatNamePrefix);
    const operation = await this.#acquireChatRenameOperation(mapping.chatId, name);
    if (operation === null) {
      const current = this.#store.findChatMappingByChatId(mapping.chatId);
      if (current === null) return "unmapped";
      return current.state === "frozen" ? "frozen" : current.state === "inactive" ? "inactive" : "superseded";
    }
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      heartbeat = this.#timers.setInterval(() => {
        try {
          this.#store.renewChatRenameOperation(
            mapping.chatId,
            operation.generation,
            this.#ownerToken,
            this.#now() + CHAT_MUTATION_LEASE_MS,
          );
        } catch {
          // Operation generation/phase CAS, not heartbeat liveness, fences the remote call.
        }
      }, CHAT_MUTATION_HEARTBEAT_MS);
      unrefTimer(heartbeat);
    } catch {
      // Timer setup failure degrades to operation-state recovery after lease expiry.
    }
    let issued = false;
    let settlement: "completed" | "failed" | "cancelled" | "ambiguous" = "cancelled";
    try {
      const chat = await this.#withApiDeadline("getChat", () => this.#api.getChat({ chatId: mapping.chatId }));
      const stateBeforeUpdate = this.#currentRenameState(summary.threadId, mapping.chatId, version);
      if (stateBeforeUpdate !== "current") return stateBeforeUpdate;
      if (chat.name === name) {
        this.#store.updateChatExpectedName(mapping.chatId, name);
        settlement = "completed";
        return "unchanged";
      }
      if (
        !this.#store.renewChatRenameOperation(
          mapping.chatId,
          operation.generation,
          this.#ownerToken,
          this.#now() + CHAT_MUTATION_LEASE_MS,
        )
      ) {
        return "superseded";
      }
      if (!this.#store.markChatRenameOperationIssued(mapping.chatId, operation.generation, this.#ownerToken)) {
        return "superseded";
      }
      issued = true;
      await this.#withApiDeadline("updateChat", () => this.#api.updateChat({ chatId: mapping.chatId, name }));
      settlement = "completed";
      const stateAfterUpdate = this.#currentRenameState(summary.threadId, mapping.chatId, version);
      if (stateAfterUpdate !== "current") return stateAfterUpdate;
      this.#store.updateChatExpectedName(mapping.chatId, name);
      return "updated";
    } catch (error) {
      settlement = issued && isAmbiguousMutationError(error) ? "ambiguous" : "failed";
      if (isChatNotFoundError(error)) {
        const transitioned = this.#store.markChatMappingState(mapping.chatId, "inactive");
        return transitioned?.state === "frozen" ? "frozen" : "inactive";
      }
      throw error;
    } finally {
      if (heartbeat !== undefined) {
        try {
          this.#timers.clearInterval(heartbeat);
        } catch {
          // Durable operation settlement below is the persistent cleanup boundary.
        }
      }
      this.#store.settleChatRenameOperation({
        chatId: mapping.chatId,
        generation: operation.generation,
        ownerToken: this.#ownerToken,
        state: settlement,
        completedAt: this.#now(),
      });
    }
  }

  async #acquireChatRenameOperation(chatId: string, expectedName: string): Promise<ChatRenameOperation | null> {
    while (true) {
      const now = this.#now();
      const operation = this.#store.claimChatRenameOperation({
        chatId,
        ownerToken: this.#ownerToken,
        expectedName,
        now,
        leaseExpiresAt: now + CHAT_MUTATION_LEASE_MS,
      });
      if (operation !== null) return operation;
      const existing = this.#store.findChatRenameOperation(chatId);
      if (existing?.state === "running" && existing.leaseExpiresAt <= now) {
        if (await this.#recoverRenameOperation(existing)) continue;
      }
      if (existing?.state === "ambiguous") {
        throw new ChatMutationRecoveryError(chatId, existing.generation, existing.expectedName, []);
      }
      const mapping = this.#store.findChatMappingByChatId(chatId);
      if (mapping === null || mapping.state !== "active") return null;
      await this.#sleep(CHAT_MUTATION_POLL_MS);
    }
  }

  async #awaitRenameOperationBeforeFreeze(chatId: string): Promise<void> {
    while (true) {
      let operation = this.#store.findChatRenameOperation(chatId);
      if (operation === null || (operation.state !== "running" && operation.state !== "ambiguous")) return;
      if (operation.state === "running" && operation.leaseExpiresAt > this.#now()) {
        await this.#sleep(CHAT_MUTATION_POLL_MS);
        continue;
      }
      if (await this.#recoverRenameOperation(operation)) continue;
      await this.#sleep(CHAT_MUTATION_POLL_MS);
    }
  }

  async #recoverRenameOperation(operation: ChatRenameOperation): Promise<boolean> {
    let candidate = operation;
    if (candidate.state === "running" && candidate.phase === "issued") {
      await this.#sleep(CHAT_MUTATION_RECOVERY_GRACE_MS);
      const afterGrace = this.#store.findChatRenameOperation(candidate.chatId);
      if (
        afterGrace === null ||
        afterGrace.generation !== candidate.generation ||
        (afterGrace.state !== "running" && afterGrace.state !== "ambiguous")
      ) {
        return true;
      }
      if (afterGrace.state === "running" && afterGrace.leaseExpiresAt > this.#now()) return false;
      candidate = afterGrace;
    }

    const recovered = this.#store.claimChatRenameRecovery({
      chatId: candidate.chatId,
      generation: candidate.generation,
      ownerToken: this.#ownerToken,
      now: this.#now(),
      leaseExpiresAt: this.#now() + CHAT_MUTATION_LEASE_MS,
    });
    if (recovered === null) return false;
    if (recovered.phase === "prepared") {
      this.#store.settleChatRenameOperation({
        chatId: recovered.chatId,
        generation: recovered.generation,
        ownerToken: this.#ownerToken,
        state: "cancelled",
        completedAt: this.#now(),
      });
      return true;
    }
    await this.#reconcileIssuedRenameOperation(recovered);
    return true;
  }

  async #reconcileIssuedRenameOperation(operation: ChatRenameOperation): Promise<void> {
    const observedNames: string[] = [];
    let consecutiveExpected = 0;
    for (let attempt = 0; attempt < CHAT_MUTATION_RECOVERY_READS; attempt += 1) {
      const current = this.#store.findChatRenameOperation(operation.chatId);
      if (
        current === null ||
        current.generation !== operation.generation ||
        (current.state !== "running" && current.state !== "ambiguous")
      ) {
        return;
      }
      let remoteName: string;
      try {
        remoteName = (
          await this.#withApiDeadline("getChat", () => this.#api.getChat({ chatId: operation.chatId }))
        ).name;
      } catch (error) {
        this.#store.settleChatRenameOperation({
          chatId: operation.chatId,
          generation: operation.generation,
          ownerToken: this.#ownerToken,
          state: "ambiguous",
          completedAt: this.#now(),
        });
        throw new ChatMutationRecoveryError(
          operation.chatId,
          operation.generation,
          operation.expectedName,
          observedNames,
          { cause: error },
        );
      }
      observedNames.push(remoteName);
      consecutiveExpected = remoteName === operation.expectedName ? consecutiveExpected + 1 : 0;
      if (consecutiveExpected >= 2) {
        const settled = this.#store.settleChatRenameOperation({
          chatId: operation.chatId,
          generation: operation.generation,
          ownerToken: this.#ownerToken,
          state: "completed",
          completedAt: this.#now(),
        });
        if (settled || this.#store.findChatRenameOperation(operation.chatId)?.state === "completed") return;
      }
      if (attempt + 1 < CHAT_MUTATION_RECOVERY_READS) {
        await this.#sleep(CHAT_MUTATION_POLL_MS);
      }
    }

    this.#store.settleChatRenameOperation({
      chatId: operation.chatId,
      generation: operation.generation,
      ownerToken: this.#ownerToken,
      state: "ambiguous",
      completedAt: this.#now(),
    });
    if (this.#store.findChatRenameOperation(operation.chatId)?.state === "completed") return;
    throw new ChatMutationRecoveryError(
      operation.chatId,
      operation.generation,
      operation.expectedName,
      observedNames,
    );
  }

  async #acquireChatMutation(chatId: string, kind: "rename" | "freeze"): Promise<boolean> {
    while (true) {
      if (kind === "freeze") await this.#awaitRenameOperationBeforeFreeze(chatId);
      const now = this.#now();
      if (
        this.#store.claimChatMutation({
          chatId,
          ownerToken: this.#ownerToken,
          kind,
          now,
          leaseExpiresAt: now + CHAT_MUTATION_LEASE_MS,
        })
      ) {
        return true;
      }
      const mapping = this.#store.findChatMappingByChatId(chatId);
      if (mapping === null || mapping.state === "frozen" || (kind === "rename" && mapping.state !== "active")) {
        return false;
      }
      await this.#sleep(CHAT_MUTATION_POLL_MS);
    }
  }

  #settleReplacedRenameJob(job: RenameJob, result: NameReconcileResult): void {
    job.version += 1;
    if (job.timer !== undefined) this.#clearScheduledTimeout(job.timer);
    job.timer = undefined;
    for (const waiter of job.waiters.splice(0)) waiter.resolve(result);
    for (const resolve of job.settledWaiters.splice(0)) resolve();
  }

  #settleFreezeRenameJob(
    threadId: string,
    chatId: string,
    job: RenameJob | undefined,
    result: NameReconcileResult,
    error?: unknown,
  ): void {
    if (job === undefined || job.chatId !== chatId || this.#renames.get(threadId) !== job) return;
    this.#renames.delete(threadId);
    if (job.timer !== undefined) this.#clearScheduledTimeout(job.timer);
    job.timer = undefined;
    for (const waiter of job.waiters.splice(0)) {
      if (error === undefined) waiter.resolve(result);
      else waiter.reject(error);
    }
    for (const resolve of job.settledWaiters.splice(0)) resolve();
  }

  #currentRenameState(
    threadId: string,
    chatId: string,
    version: number,
  ): "current" | "superseded" | "frozen" | "inactive" | "unmapped" {
    const job = this.#renames.get(threadId);
    if (job === undefined || job.version !== version) return "superseded";
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping === null || mapping.chatId !== chatId) return "unmapped";
    if (mapping.state === "frozen") return "frozen";
    if (mapping.state === "inactive") return "inactive";
    return "current";
  }

}

function successfulResponse(operation: string, response: unknown): Record<string, unknown> {
  if (!isRecord(response)) throw new FeishuApiResponseError(operation, "response is not an object");
  if (response.code !== undefined && typeof response.code !== "number") {
    throw new FeishuApiResponseError(operation, "code is malformed");
  }
  if (typeof response.code === "number" && response.code !== 0) {
    throw new FeishuApiError(operation, response.code, typeof response.msg === "string" ? response.msg : "unknown error");
  }
  return response;
}

function responseData(operation: string, response: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(response.data)) throw new FeishuApiResponseError(operation, "data is missing");
  return response.data;
}

export function createOfficialFeishuGroupApi(
  client: Pick<Client, "im">,
  _options: { botOpenId?: string } = {},
): FeishuGroupApi {
  return {
    async createChat(input) {
      const operation = "im.chat.create";
      const response = successfulResponse(
        operation,
        await client.im.chat.create({
          data: {
            name: input.name,
            description: input.description,
            user_id_list: input.memberOpenIds,
            chat_mode: "group",
            chat_type: "private",
            group_message_type: "chat",
          },
          params: { user_id_type: "open_id", uuid: input.uuid },
        }),
      );
      const chatId = responseData(operation, response).chat_id;
      if (typeof chatId !== "string" || chatId.length === 0) {
        throw new FeishuApiResponseError(operation, "data.chat_id is missing");
      }
      return { chatId };
    },
    async searchBotChats(input) {
      const operation = "im.chat.search";
      const chats: Array<{ chatId: string; name: string }> = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
        const response = successfulResponse(
          operation,
          await client.im.chat.search({
            params: {
              query: input.exactName,
              page_size: 100,
              user_id_type: "open_id",
              ...(pageToken === undefined ? {} : { page_token: pageToken }),
            },
          }),
        );
        const data = responseData(operation, response);
        if (!Array.isArray(data.items) || typeof data.has_more !== "boolean") {
          throw new FeishuApiResponseError(operation, "data.items or data.has_more is malformed");
        }
        for (const item of data.items) {
          if (!isRecord(item) || typeof item.chat_id !== "string" || typeof item.name !== "string") {
            throw new FeishuApiResponseError(operation, "data.items contains a malformed chat");
          }
          chats.push({ chatId: item.chat_id, name: item.name });
        }
        if (!data.has_more) return chats;
        if (typeof data.page_token !== "string" || data.page_token.length === 0 || data.page_token === pageToken) {
          throw new FeishuApiResponseError(operation, "data.page_token is missing or repeated");
        }
        pageToken = data.page_token;
      }
      throw new FeishuApiResponseError(operation, `pagination exceeded ${MAX_SEARCH_PAGES} pages`);
    },
    async getChat(input) {
      const operation = "im.chat.get";
      const response = successfulResponse(operation, await client.im.chat.get({ path: { chat_id: input.chatId } }));
      const data = responseData(operation, response);
      const name = data.name;
      if (typeof name !== "string") throw new FeishuApiResponseError(operation, "data.name is missing");
      const description = data.description;
      if (description !== undefined && typeof description !== "string") {
        throw new FeishuApiResponseError(operation, "data.description is malformed");
      }
      return { name, description: description ?? "" };
    },
    async updateChat(input) {
      const operation = "im.chat.update";
      successfulResponse(
        operation,
        await client.im.chat.update({ path: { chat_id: input.chatId }, data: { name: input.name } }),
      );
    },
    async updateChatDescription(input) {
      const operation = "im.chat.update";
      successfulResponse(
        operation,
        await client.im.chat.update({ path: { chat_id: input.chatId }, data: { description: input.description } }),
      );
    },
    async uploadChatAvatar(input) {
      const operation = "im.image.create";
      const response = await client.im.image.create({ data: { image_type: "avatar", image: input.image } });
      if (!isRecord(response)) throw new FeishuApiResponseError(operation, "response is missing");
      const imageKey = response.image_key;
      if (typeof imageKey !== "string" || imageKey.length === 0) {
        throw new FeishuApiResponseError(operation, "data.image_key is missing");
      }
      return { imageKey };
    },
    async updateChatAvatar(input) {
      const operation = "im.chat.update";
      successfulResponse(
        operation,
        await client.im.chat.update({ path: { chat_id: input.chatId }, data: { avatar: input.imageKey } }),
      );
    },
  };
}
