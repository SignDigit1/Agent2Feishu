import { createHash } from "node:crypto";

import { expectedChatName } from "@codex-feishu/core/naming";
import type { OutboundIntent, SyncStore, ThreadChatMapping } from "@codex-feishu/core/store";
import type { Client } from "@larksuiteoapi/node-sdk";

const CREATE_RECONCILIATION_WINDOW_MS = 60_000;
const NAME_DEBOUNCE_MS = 5_000;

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

export class GroupCreationNeedsConfirmationError extends Error {
  readonly code = "needs_confirmation";

  constructor(readonly threadId: string) {
    super(`Group creation for thread ${threadId} needs confirmation`);
    this.name = "GroupCreationNeedsConfirmationError";
  }
}

interface RenameWaiter {
  resolve: (result: NameReconcileResult) => void;
  reject: (error: unknown) => void;
}

interface PendingRename {
  timer: ReturnType<typeof setTimeout>;
  summary: ThreadGroupSummary;
  waiters: RenameWaiter[];
}

interface FeishuGroupsOptions {
  store: SyncStore;
  api: FeishuGroupApi;
  ownerOpenId: string;
  now?: () => number;
}

function chatUuid(threadId: string): string {
  return createHash("sha256").update(`chat:${threadId}`).digest("hex").slice(0, 50);
}

function errorProperty(error: unknown, key: string): unknown {
  return typeof error === "object" && error !== null ? Reflect.get(error, key) : undefined;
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
  if (intent.state !== "completed" || typeof intent.result !== "object" || intent.result === null) return null;
  const chatId = Reflect.get(intent.result, "chatId");
  return typeof chatId === "string" && chatId.length > 0 ? chatId : null;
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
  readonly #creates = new Map<string, Promise<{ chatId: string }>>();
  readonly #renames = new Map<string, PendingRename>();

  constructor(options: FeishuGroupsOptions) {
    this.#store = options.store;
    this.#api = options.api;
    this.#ownerOpenId = options.ownerOpenId;
    this.#now = options.now ?? Date.now;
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

    const intentKey = createIntentKey(summary, mapping);
    const priorIntent = this.#store.findOutboundIntent(intentKey);
    if (priorIntent?.state === "needs_confirmation") {
      throw new GroupCreationNeedsConfirmationError(summary.threadId);
    }
    if (priorIntent?.state === "completed") {
      const chatId = completedChatId(priorIntent);
      if (chatId === null) throw new Error(`Completed group intent ${intentKey} has no chat ID`);
      this.#bind(summary, chatId);
      return { chatId };
    }
    if (priorIntent?.state === "pending") {
      return this.#reconcilePendingCreation(summary, priorIntent);
    }

    const name = expectedName(summary);
    const intent = this.#store.recordOutboundIntent({
      idempotencyKey: intentKey,
      kind: "create-chat",
      payload: { threadId: summary.threadId, expectedName: name, uuid: chatUuid(summary.threadId) },
      createdAt: this.#now(),
    });
    try {
      const created = await this.#api.createChat({
        name,
        memberOpenIds: [this.#ownerOpenId],
        uuid: chatUuid(summary.threadId),
      });
      this.#store.completeOutboundIntent(intentKey, { chatId: created.chatId }, this.#now());
      this.#bind(summary, created.chatId);
      return created;
    } catch (error) {
      if (!isAmbiguousMutationError(error)) throw error;
      return this.#reconcilePendingCreation(summary, intent);
    }
  }

  async #reconcilePendingCreation(
    summary: ThreadGroupSummary,
    intent: OutboundIntent,
  ): Promise<{ chatId: string }> {
    if (this.#now() - intent.createdAt <= CREATE_RECONCILIATION_WINDOW_MS) {
      const name = expectedName(summary);
      const visible = await this.#api.searchBotChats({ exactName: name });
      const exact = visible.filter((chat) => chat.name === name && chat.chatId.length > 0);
      if (exact.length === 1) {
        this.#store.completeOutboundIntent(intent.idempotencyKey, { chatId: exact[0]!.chatId }, this.#now());
        this.#bind(summary, exact[0]!.chatId);
        return { chatId: exact[0]!.chatId };
      }
    }
    this.#store.markOutboundIntentNeedsConfirmation(intent.idempotencyKey);
    throw new GroupCreationNeedsConfirmationError(summary.threadId);
  }

  reconcileChatName(summary: ThreadGroupSummary): Promise<NameReconcileResult> {
    const mapping = this.#store.findThreadChatMapping(summary.threadId);
    if (mapping === null) return Promise.resolve("unmapped");
    if (mapping.state === "frozen") return Promise.resolve("frozen");
    if (mapping.state === "inactive") return Promise.resolve("inactive");

    return new Promise<NameReconcileResult>((resolve, reject) => {
      const pending = this.#renames.get(summary.threadId);
      const waiters = pending?.waiters ?? [];
      waiters.push({ resolve, reject });
      if (pending !== undefined) clearTimeout(pending.timer);
      const next: PendingRename = {
        summary,
        waiters,
        timer: setTimeout(() => void this.#flushRename(summary.threadId), NAME_DEBOUNCE_MS),
      };
      this.#renames.set(summary.threadId, next);
    });
  }

  freezeChatMapping(chatId: string): boolean {
    const mapping = this.#store.markChatMappingState(chatId, "frozen");
    if (mapping === null) return false;
    const pending = this.#renames.get(mapping.threadId);
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      this.#renames.delete(mapping.threadId);
      for (const waiter of pending.waiters) waiter.resolve("frozen");
    }
    return true;
  }

  async #flushRename(threadId: string): Promise<void> {
    const pending = this.#renames.get(threadId);
    if (pending === undefined) return;
    this.#renames.delete(threadId);
    try {
      const result = await this.#applyExpectedName(pending.summary);
      for (const waiter of pending.waiters) waiter.resolve(result);
    } catch (error) {
      for (const waiter of pending.waiters) waiter.reject(error);
    }
  }

  async #applyExpectedName(summary: ThreadGroupSummary): Promise<NameReconcileResult> {
    const mapping = this.#store.findThreadChatMapping(summary.threadId);
    if (mapping === null) return "unmapped";
    if (mapping.state === "frozen") return "frozen";
    if (mapping.state === "inactive") return "inactive";
    const name = expectedName(summary);
    try {
      const chat = await this.#api.getChat({ chatId: mapping.chatId });
      if (chat.name === name) {
        this.#store.updateChatExpectedName(mapping.chatId, name);
        return "unchanged";
      }
      await this.#api.updateChat({ chatId: mapping.chatId, name });
      this.#store.updateChatExpectedName(mapping.chatId, name);
      return "updated";
    } catch (error) {
      if (!isChatNotFoundError(error)) throw error;
      this.#store.markChatMappingState(mapping.chatId, "inactive");
      return "inactive";
    }
  }

  #bind(summary: ThreadGroupSummary, chatId: string): void {
    this.#store.bindThreadChat({
      threadId: summary.threadId,
      chatId,
      projectKey: summary.projectKey,
      expectedName: expectedName(summary),
    });
  }
}

export function createOfficialFeishuGroupApi(client: Pick<Client, "im">): FeishuGroupApi {
  return {
    async createChat(input) {
      const response = await client.im.chat.create({
        data: {
          name: input.name,
          user_id_list: input.memberOpenIds,
          chat_mode: "group",
          chat_type: "private",
          group_message_type: "chat",
        },
        params: { user_id_type: "open_id", uuid: input.uuid },
      });
      const chatId = response.data?.chat_id;
      if (typeof chatId !== "string" || chatId.length === 0) throw new Error("Feishu create chat returned no chat_id");
      return { chatId };
    },
    async searchBotChats(input) {
      const response = await client.im.chat.search({
        params: { query: input.exactName, page_size: 100, user_id_type: "open_id" },
      });
      return (response.data?.items ?? []).flatMap((chat) =>
        typeof chat.chat_id === "string" && typeof chat.name === "string"
          ? [{ chatId: chat.chat_id, name: chat.name }]
          : [],
      );
    },
    async getChat(input) {
      const response = await client.im.chat.get({ path: { chat_id: input.chatId } });
      return { name: response.data?.name ?? "" };
    },
    async updateChat(input) {
      await client.im.chat.update({ path: { chat_id: input.chatId }, data: { name: input.name } });
    },
  };
}
