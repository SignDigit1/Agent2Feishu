import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import { admitMessage, type ActiveChatMappingLookup } from "@codex-feishu/feishu/policy";
import type { Client } from "@larksuiteoapi/node-sdk";

const DEFAULT_INTERVAL_MS = 5_000;
const HISTORY_OVERLAP_MS = 60_000;
const SEEN_RETENTION_MS = 2 * HISTORY_OVERLAP_MS;
const MAX_PAGES_PER_CHAT = 10;
const MAX_MESSAGE_AGE_MS = 12 * 60 * 60 * 1_000;

export interface FeishuHistoryItem {
  message_id?: string;
  chat_id?: string;
  msg_type?: string;
  create_time?: string;
  sender?: {
    id: string;
    id_type: string;
    sender_type: string;
  };
  body?: { content: string };
  mentions?: Array<{
    key: string;
    id: string;
    id_type: string;
    name: string;
  }>;
}

export interface FeishuHistoryPage {
  items: FeishuHistoryItem[];
  hasMore: boolean;
  pageToken?: string;
}

export interface FeishuHistoryQuery {
  chatId: string;
  startTimeSeconds: string;
  endTimeSeconds: string;
  pageToken?: string;
}

export interface FeishuHistoryTimers {
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface FeishuHistoryPollerOptions {
  ownerOpenId: string;
  botOpenId: string;
  mappingLookup: ActiveChatMappingLookup;
  listActiveChatIds(): string[];
  listMessages(input: FeishuHistoryQuery): Promise<FeishuHistoryPage>;
  onMessage(message: InboundFeishuMessage): Promise<void> | void;
  now?: () => number;
  intervalMs?: number;
  timers?: FeishuHistoryTimers;
  warn?(message: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageText(item: FeishuHistoryItem, botOpenId: string): string | null {
  if (item.msg_type !== "text" || typeof item.body?.content !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(item.body.content);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.text !== "string") return null;
  let text = parsed.text;
  for (const mention of item.mentions ?? []) {
    if (mention.id !== botOpenId || mention.key.length === 0) continue;
    if (!mention.key.startsWith("@")) text = text.split(`@${mention.key}`).join("");
    text = text.split(mention.key).join("");
  }
  text = text.trim();
  return text.length === 0 ? null : text;
}

function inboundMessage(
  item: FeishuHistoryItem,
  botOpenId: string,
): InboundFeishuMessage | null {
  const messageId = item.message_id;
  const chatId = item.chat_id;
  const senderOpenId = item.sender?.id;
  const createdAt = Number(item.create_time);
  const text = messageText(item, botOpenId);
  if (
    typeof messageId !== "string" || messageId.length === 0 ||
    typeof chatId !== "string" || chatId.length === 0 ||
    item.sender?.sender_type !== "user" || item.sender.id_type !== "open_id" ||
    typeof senderOpenId !== "string" || senderOpenId.length === 0 ||
    !Number.isFinite(createdAt) || text === null
  ) {
    return null;
  }
  return {
    eventId: `poll:${messageId}`,
    messageId,
    chatId,
    senderOpenId,
    text,
    mentionedBot: (item.mentions ?? []).some((mention) => mention.id === botOpenId),
    createdAt,
    attachments: [],
  };
}

export class FeishuHistoryPoller {
  readonly #options: FeishuHistoryPollerOptions;
  readonly #now: () => number;
  readonly #timers: FeishuHistoryTimers;
  readonly #startedAt: number;
  readonly #watermarks = new Map<string, number>();
  readonly #seen = new Map<string, number>();
  #interval: ReturnType<typeof setInterval> | undefined;
  #polling: Promise<void> | undefined;
  #accepting = true;

  constructor(options: FeishuHistoryPollerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#timers = options.timers ?? { setInterval, clearInterval };
    this.#startedAt = this.#now();
  }

  async start(): Promise<void> {
    if (this.#interval !== undefined) return this.flush();
    this.#interval = this.#timers.setInterval(() => {
      void this.flush().catch(() => undefined);
    }, this.#options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.#interval.unref?.();
  }

  flush(): Promise<void> {
    if (!this.#accepting) return this.#polling ?? Promise.resolve();
    this.#polling ??= this.#poll().finally(() => {
      this.#polling = undefined;
    });
    return this.#polling;
  }

  async close(): Promise<void> {
    this.#accepting = false;
    if (this.#interval !== undefined) {
      this.#timers.clearInterval(this.#interval);
      this.#interval = undefined;
    }
    await this.#polling;
  }

  async #poll(): Promise<void> {
    const now = this.#now();
    for (const [messageId, createdAt] of this.#seen) {
      if (createdAt < now - SEEN_RETENTION_MS) this.#seen.delete(messageId);
    }
    const activeChatIds = this.#options.listActiveChatIds();
    const active = new Set(activeChatIds);
    for (const chatId of this.#watermarks.keys()) {
      if (!active.has(chatId)) this.#watermarks.delete(chatId);
    }
    const results = await Promise.all(activeChatIds.map(async (chatId) => {
      try {
        await this.#pollChat(chatId, now);
        return true;
      } catch {
        return false;
      }
    }));
    if (results.some((succeeded) => !succeeded)) {
      this.#options.warn?.("Feishu message history polling failed; WebSocket delivery remains active");
    }
  }

  async #pollChat(chatId: string, now: number): Promise<void> {
    let watermark = this.#watermarks.get(chatId) ?? this.#startedAt;
    let pageToken: string | undefined;
    const visitedTokens = new Set<string>();
    for (let page = 0; page < MAX_PAGES_PER_CHAT; page += 1) {
      const response = await this.#options.listMessages({
        chatId,
        startTimeSeconds: String(Math.floor(Math.max(this.#startedAt, watermark - HISTORY_OVERLAP_MS) / 1_000)),
        endTimeSeconds: String(Math.floor(now / 1_000)),
        ...(pageToken === undefined ? {} : { pageToken }),
      });
      for (const item of response.items) {
        const createdAt = Number(item.create_time);
        if (Number.isFinite(createdAt)) watermark = Math.max(watermark, createdAt);
        if (!this.#accepting || createdAt < this.#startedAt || createdAt > now) continue;
        const message = inboundMessage(item, this.#options.botOpenId);
        if (message === null || this.#seen.has(message.messageId)) continue;
        const admission = admitMessage(message, {
          ownerOpenId: this.#options.ownerOpenId,
          botOpenId: this.#options.botOpenId,
          mappingLookup: this.#options.mappingLookup,
          now,
          maxAgeMs: MAX_MESSAGE_AGE_MS,
        });
        if (!admission.accepted) {
          this.#seen.set(message.messageId, message.createdAt);
          continue;
        }
        await this.#options.onMessage(message);
        this.#seen.set(message.messageId, message.createdAt);
      }
      if (!response.hasMore || response.pageToken === undefined || visitedTokens.has(response.pageToken)) break;
      visitedTokens.add(response.pageToken);
      pageToken = response.pageToken;
    }
    this.#watermarks.set(chatId, watermark);
  }
}

export function createOfficialFeishuHistoryApi(client: Pick<Client, "im">): {
  listMessages(input: FeishuHistoryQuery): Promise<FeishuHistoryPage>;
} {
  return {
    async listMessages(input) {
      const response = await client.im.v1.message.list({
        params: {
          container_id_type: "chat",
          container_id: input.chatId,
          start_time: input.startTimeSeconds,
          end_time: input.endTimeSeconds,
          sort_type: "ByCreateTimeAsc",
          page_size: 50,
          ...(input.pageToken === undefined ? {} : { page_token: input.pageToken }),
        },
      });
      if (response.code !== undefined && response.code !== 0) {
        throw new Error(`Feishu message history list failed (${response.code})`);
      }
      return {
        items: response.data?.items ?? [],
        hasMore: response.data?.has_more ?? false,
        ...(response.data?.page_token === undefined ? {} : { pageToken: response.data.page_token }),
      };
    },
  };
}
