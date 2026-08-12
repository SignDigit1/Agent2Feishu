import { createHash, randomUUID } from "node:crypto";

import { expectedChatName } from "@codex-feishu/core/naming";
import type { OutboundIntent, SyncStore, ThreadChatMapping } from "@codex-feishu/core/store";
import type { Client } from "@larksuiteoapi/node-sdk";

const CREATE_RECONCILIATION_WINDOW_MS = 60_000;
const CREATE_ATTEMPT_LEASE_MS = 15_000;
const CREATE_ATTEMPT_HEARTBEAT_MS = 5_000;
const NAME_DEBOUNCE_MS = 5_000;
const MAX_SEARCH_PAGES = 20;

export interface ThreadGroupSummary {
  threadId: string;
  projectKey: string;
  project: string;
  thread: string;
  archived: boolean;
}

export interface FeishuGroupApi {
  createChat(input: { name: string; memberOpenIds: string[]; uuid: string }): Promise<{ chatId: string }>;
  searchBotChats(input: { exactName: string }): Promise<Array<{ chatId: string; name: string }>>;
  getChat(input: { chatId: string }): Promise<{ name: string }>;
  updateChat(input: { chatId: string; name: string }): Promise<void>;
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
}

interface FeishuGroupsOptions {
  store: SyncStore;
  api: FeishuGroupApi;
  ownerOpenId: string;
  now?: () => number;
  ownerToken?: string;
  timers?: FeishuGroupTimers;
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
  return (
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    name === "AbortError" ||
    name === "TimeoutError"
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

function expectedName(summary: ThreadGroupSummary): string {
  return expectedChatName({ project: summary.project, thread: summary.thread, archived: summary.archived });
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
  readonly #creates = new Map<string, Promise<{ chatId: string }>>();
  readonly #renames = new Map<string, RenameJob>();

  constructor(options: FeishuGroupsOptions) {
    this.#store = options.store;
    this.#api = options.api;
    this.#ownerOpenId = options.ownerOpenId;
    this.#now = options.now ?? Date.now;
    this.#ownerToken = options.ownerToken ?? randomUUID();
    this.#timers = options.timers ?? { setInterval, clearInterval };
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
    if (mapping?.state === "active" || mapping?.state === "frozen") return { chatId: mapping.chatId };

    const now = this.#now();
    const intentKey = createIntentKey(summary, mapping);
    const desiredName = expectedName(summary);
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
      this.#bind(summary, chatId, payload.expectedName);
      return { chatId };
    }
    if (!claim.acquired) throw new GroupCreationInProgressError(summary.threadId);
    if (!claim.isNew) {
      return this.#withAttemptHeartbeat(intent.idempotencyKey, () =>
        this.#reconcilePendingCreation(summary, intent, payload),
      );
    }

    return this.#withAttemptHeartbeat(intent.idempotencyKey, async () => {
      try {
        const created = await this.#api.createChat({
          name: payload.expectedName,
          memberOpenIds: [this.#ownerOpenId],
          uuid: payload.uuid,
        });
        return this.#completeAndBind(summary, intentKey, payload, created.chatId);
      } catch (error) {
        if (isAmbiguousMutationError(error)) return this.#reconcilePendingCreation(summary, intent, payload);
        this.#store.resetOutboundIntentAttempt(intent.idempotencyKey, this.#ownerToken);
        throw error;
      }
    });
  }

  async #withAttemptHeartbeat<T>(idempotencyKey: string, operation: () => Promise<T>): Promise<T> {
    const heartbeat = this.#timers.setInterval(() => {
      this.#store.renewOutboundIntentAttempt(
        idempotencyKey,
        this.#ownerToken,
        this.#now() + CREATE_ATTEMPT_LEASE_MS,
      );
    }, CREATE_ATTEMPT_HEARTBEAT_MS);
    try {
      return await operation();
    } finally {
      this.#timers.clearInterval(heartbeat);
    }
  }

  async #reconcilePendingCreation(
    summary: ThreadGroupSummary,
    intent: OutboundIntent,
    payload: CreateIntentPayload,
  ): Promise<{ chatId: string }> {
    const age = this.#now() - intent.createdAt;
    if (age >= 0 && age <= CREATE_RECONCILIATION_WINDOW_MS) {
      const visible = await this.#api.searchBotChats({ exactName: payload.expectedName });
      const exact = visible.filter((chat) => chat.name === payload.expectedName && chat.chatId.length > 0);
      if (exact.length === 1) {
        return this.#completeAndBind(summary, intent.idempotencyKey, payload, exact[0]!.chatId);
      }
    }
    const confirmation = this.#store.markOutboundIntentAttemptNeedsConfirmation(intent.idempotencyKey, this.#ownerToken);
    if (confirmation.marked || confirmation.intent.state === "needs_confirmation") {
      throw new GroupCreationNeedsConfirmationError(summary.threadId);
    }
    if (confirmation.intent.state === "completed") {
      const chatId = completedChatId(confirmation.intent);
      if (chatId !== null) {
        this.#bind(summary, chatId, payload.expectedName);
        return { chatId };
      }
    }
    throw new GroupCreationInProgressError(summary.threadId);
  }

  #completeAndBind(
    summary: ThreadGroupSummary,
    intentKey: string,
    payload: CreateIntentPayload,
    chatId: string,
  ): { chatId: string } {
    const completion = this.#store.completeOutboundIntentAttempt(
      intentKey,
      this.#ownerToken,
      { chatId },
      this.#now(),
    );
    if (completion.completed) {
      this.#bind(summary, chatId, payload.expectedName);
      return { chatId };
    }
    if (completion.intent.state === "completed") {
      const completedId = completedChatId(completion.intent);
      if (completedId === null) throw new Error(`Completed group intent ${intentKey} has no chat ID`);
      this.#bind(summary, completedId, payload.expectedName);
      return { chatId: completedId };
    }
    if (completion.intent.state === "needs_confirmation") {
      throw new GroupCreationNeedsConfirmationError(summary.threadId);
    }
    throw new GroupCreationInProgressError(summary.threadId);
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
        for (const waiter of job.waiters) waiter.resolve("inactive");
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
      if (job.timer !== undefined) clearTimeout(job.timer);
      const scheduledVersion = job.version;
      job.timer = setTimeout(() => {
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

  async freezeChatMapping(chatId: string): Promise<boolean> {
    const mapping = this.#store.findChatMappingByChatId(chatId);
    if (mapping === null) return false;
    const job = this.#renames.get(mapping.threadId);
    if (job !== undefined && job.chatId === chatId) {
      job.version += 1;
      job.freezeRequested = true;
      job.ready = false;
      if (job.timer !== undefined) clearTimeout(job.timer);
      job.timer = undefined;
      if (job.running) {
        await new Promise<void>((resolve) => job.settledWaiters.push(resolve));
      }
    }
    const frozen = this.#store.freezeChatMapping(chatId);
    if (job !== undefined && job.chatId === chatId && this.#renames.get(mapping.threadId) === job) {
      this.#renames.delete(mapping.threadId);
      for (const waiter of job.waiters) waiter.resolve("frozen");
    }
    if (frozen === null) return false;
    return true;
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
      if (this.#renames.get(threadId) !== job) return;
      job.running = false;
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
    const name = expectedName(summary);
    try {
      const chat = await this.#api.getChat({ chatId: mapping.chatId });
      const stateBeforeUpdate = this.#currentRenameState(summary.threadId, mapping.chatId, version);
      if (stateBeforeUpdate !== "current") return stateBeforeUpdate;
      if (chat.name === name) {
        this.#store.updateChatExpectedName(mapping.chatId, name);
        return "unchanged";
      }
      await this.#api.updateChat({ chatId: mapping.chatId, name });
      const stateAfterUpdate = this.#currentRenameState(summary.threadId, mapping.chatId, version);
      if (stateAfterUpdate !== "current") return stateAfterUpdate;
      this.#store.updateChatExpectedName(mapping.chatId, name);
      return "updated";
    } catch (error) {
      if (!isChatNotFoundError(error)) throw error;
      const transitioned = this.#store.markChatMappingState(mapping.chatId, "inactive");
      return transitioned?.state === "frozen" ? "frozen" : "inactive";
    }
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

  #bind(summary: ThreadGroupSummary, chatId: string, boundName: string): void {
    this.#store.bindThreadChat({
      threadId: summary.threadId,
      chatId,
      projectKey: summary.projectKey,
      expectedName: boundName,
    });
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

export function createOfficialFeishuGroupApi(client: Pick<Client, "im">): FeishuGroupApi {
  return {
    async createChat(input) {
      const operation = "im.chat.create";
      const response = successfulResponse(
        operation,
        await client.im.chat.create({
          data: {
            name: input.name,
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
      const name = responseData(operation, response).name;
      if (typeof name !== "string") throw new FeishuApiResponseError(operation, "data.name is missing");
      return { name };
    },
    async updateChat(input) {
      const operation = "im.chat.update";
      successfulResponse(
        operation,
        await client.im.chat.update({ path: { chat_id: input.chatId }, data: { name: input.name } }),
      );
    },
  };
}
