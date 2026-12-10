import type { InboundFeishuAttachment, InboundFeishuMessage } from "@codex-feishu/core/contracts";
import { prependQuotedFeishuMessage } from "@codex-feishu/feishu/channel";
import { admitMessage, type ActiveChatMappingLookup } from "@codex-feishu/feishu/policy";
import type { Client } from "@larksuiteoapi/node-sdk";
import type { FeishuHistoryHealthUpdate } from "./feishu-inbound-health.js";

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONCURRENT_CHATS = 8;
// Eight actual requests/second, including pagination, reserves more than half
// of Feishu's 1000/minute history quota for other clients and operations.
const DEFAULT_MAX_CHATS_PER_POLL = 40;
const MAX_REQUESTS_PER_SECOND = 8;
const RECENT_CHATS_PER_POLL = 4;
const WARM_CHAT_INTERVAL_MS = 60_000;
const IDLE_CHAT_INTERVAL_MS = 10 * 60_000;
const DEFAULT_STARTUP_LOOKBACK_MS = 15 * 60_000;
const HISTORY_OVERLAP_MS = 60_000;
const SEEN_RETENTION_MS = 2 * HISTORY_OVERLAP_MS;
const MAX_PAGES_PER_CHAT = 10;
const MAX_MESSAGE_AGE_MS = 12 * 60 * 60 * 1_000;
const MAX_QUOTED_TEXT_CHARS = 12_000;

export interface FeishuHistoryItem {
  message_id?: string;
  root_id?: string;
  parent_id?: string;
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
  listChatActivity?(): ReadonlyMap<string, number>;
  listMessages(input: FeishuHistoryQuery): Promise<FeishuHistoryPage>;
  resolveQuotedMessage?(messageId: string): Promise<string | null>;
  onMessage(message: InboundFeishuMessage): Promise<void> | void;
  now?: () => number;
  intervalMs?: number;
  requestTimeoutMs?: number;
  maxConcurrentChats?: number;
  maxChatsPerPoll?: number;
  startupLookbackMs?: number;
  timers?: FeishuHistoryTimers;
  warn?(message: string): void;
  onHealth?(update: FeishuHistoryHealthUpdate): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsedContent(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function findCardText(value: unknown, elementId: string): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findCardText(item, elementId);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  if (value.element_id === elementId && typeof value.content === "string" && value.content.trim().length > 0) {
    return value.content.trim();
  }
  for (const child of Object.values(value)) {
    const found = findCardText(child, elementId);
    if (found !== null) return found;
  }
  return null;
}

function richTextRows(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const rows = value.flatMap((row) => {
    if (!Array.isArray(row)) return [];
    const text = row.flatMap((element) => {
      if (!isRecord(element)) return [];
      if ((element.tag === "text" || element.tag === "md" || element.tag === "a" || element.tag === "code_block") && typeof element.text === "string") {
        return [element.text];
      }
      return [];
    }).join("").trim();
    return text.length === 0 ? [] : [text];
  });
  return rows.length === 0 ? null : rows.join("\n");
}

function quotedMessageText(item: FeishuHistoryItem): string | null {
  if (typeof item.body?.content !== "string") return null;
  const content = parsedContent(item.body.content);
  let text: string | null = null;
  if (item.msg_type === "text" && isRecord(content) && typeof content.text === "string") {
    text = content.text;
  } else if (item.msg_type === "post" && isRecord(content)) {
    const localized = isRecord(content.zh_cn) ? content.zh_cn : content;
    text = richTextRows(localized.content_v2) ?? richTextRows(localized.content);
  } else if (item.msg_type === "interactive" && isRecord(content)) {
    text = findCardText(content, "reply_body");
    if (text === null && isRecord(content.config) && isRecord(content.config.summary) && typeof content.config.summary.content === "string") {
      text = content.config.summary.content;
    }
  }
  if (text === null || text.trim().length === 0) return null;
  const trimmed = text.trim();
  return trimmed.length <= MAX_QUOTED_TEXT_CHARS ? trimmed : `${trimmed.slice(0, MAX_QUOTED_TEXT_CHARS - 1)}…`;
}

function stripBotMentions(text: string, item: FeishuHistoryItem, botOpenId: string): string {
  for (const mention of item.mentions ?? []) {
    if (mention.id !== botOpenId || mention.key.length === 0) continue;
    if (!mention.key.startsWith("@")) text = text.split(`@${mention.key}`).join("");
    text = text.split(mention.key).join("");
  }
  return text.trim();
}

function attachment(fileKey: unknown, name: unknown, type: "image" | "file"): InboundFeishuAttachment | null {
  if (typeof fileKey !== "string" || fileKey.length === 0) return null;
  return {
    fileKey,
    name: typeof name === "string" && name.length > 0 ? name : type,
    mimeType: type === "image" ? "image/*" : null,
    sizeBytes: null,
  };
}

function richTextAttachments(value: unknown): InboundFeishuAttachment[] {
  const found: InboundFeishuAttachment[] = [];
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) {
      for (const child of candidate) visit(child);
      return;
    }
    if (!isRecord(candidate)) return;
    const image = candidate.tag === "img" || candidate.tag === "image"
      ? attachment(candidate.image_key, candidate.alt, "image")
      : null;
    const file = candidate.tag === "file"
      ? attachment(candidate.file_key, candidate.file_name, "file")
      : null;
    if (image !== null) found.push(image);
    if (file !== null) found.push(file);
    for (const child of Object.values(candidate)) visit(child);
  };
  visit(value);
  return Array.from(new Map(found.map((item) => [`${item.mimeType ?? "file"}:${item.fileKey}`, item])).values());
}

function messagePayload(item: FeishuHistoryItem, botOpenId: string): { text: string; attachments: InboundFeishuAttachment[] } | null {
  if (typeof item.body?.content !== "string") return null;
  const parsed = parsedContent(item.body.content);
  if (!isRecord(parsed)) return null;
  let text = "";
  let attachments: InboundFeishuAttachment[] = [];
  if (item.msg_type === "text" && typeof parsed.text === "string") {
    text = parsed.text;
  } else if (item.msg_type === "post") {
    const localized = isRecord(parsed.zh_cn) ? parsed.zh_cn : parsed;
    const title = typeof localized.title === "string" ? localized.title.trim() : "";
    const rows = richTextRows(localized.content_v2) ?? richTextRows(localized.content) ?? "";
    text = [title, rows].filter((part) => part.length > 0).join("\n");
    attachments = richTextAttachments(localized.content_v2 ?? localized.content);
  } else if (item.msg_type === "image") {
    const image = attachment(parsed.image_key, undefined, "image");
    if (image !== null) attachments.push(image);
  } else if (item.msg_type === "file") {
    const file = attachment(parsed.file_key, parsed.file_name, "file");
    if (file !== null) attachments.push(file);
  } else {
    return null;
  }
  text = stripBotMentions(text, item, botOpenId);
  return text.length === 0 && attachments.length === 0 ? null : { text, attachments };
}

function inboundMessage(
  item: FeishuHistoryItem,
  botOpenId: string,
): InboundFeishuMessage | null {
  const messageId = item.message_id;
  const chatId = item.chat_id;
  const senderOpenId = item.sender?.id;
  const createdAt = Number(item.create_time);
  const payload = messagePayload(item, botOpenId);
  if (
    typeof messageId !== "string" || messageId.length === 0 ||
    typeof chatId !== "string" || chatId.length === 0 ||
    item.sender?.sender_type !== "user" || item.sender.id_type !== "open_id" ||
    typeof senderOpenId !== "string" || senderOpenId.length === 0 ||
    !Number.isFinite(createdAt) || payload === null
  ) {
    return null;
  }
  return {
    eventId: `poll:${messageId}`,
    messageId,
    chatId,
    senderOpenId,
    text: payload.text,
    mentionedBot: (item.mentions ?? []).some((mention) => mention.id === botOpenId),
    createdAt,
    attachments: payload.attachments,
    ...(typeof item.parent_id === "string" && item.parent_id.length > 0 ? { parentMessageId: item.parent_id } : {}),
  };
}

export class FeishuHistoryPoller {
  readonly #options: FeishuHistoryPollerOptions;
  readonly #now: () => number;
  readonly #timers: FeishuHistoryTimers;
  readonly #startedAt: number;
  readonly #watermarks = new Map<string, number>();
  readonly #seen = new Map<string, number>();
  readonly #inFlightChats = new Map<string, symbol>();
  #interval: ReturnType<typeof setInterval> | undefined;
  #polling: Promise<void> | undefined;
  #accepting = true;
  readonly #nextPollAt = new Map<string, number>();
  readonly #lastAttemptAt = new Map<string, number>();
  readonly #observedActivity = new Map<string, number>();
  readonly #requestStarts: number[] = [];
  #lastSuccessfulPollAt = 0;
  #historyUnavailableWarned = false;

  constructor(options: FeishuHistoryPollerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#timers = options.timers ?? { setInterval, clearInterval };
    this.#startedAt = this.#now() - (options.startupLookbackMs ?? DEFAULT_STARTUP_LOOKBACK_MS);
  }

  async start(): Promise<void> {
    if (this.#interval !== undefined) return this.flush();
    void this.flush().catch(() => undefined);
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
    const activity = this.#options.listChatActivity?.();
    const active = new Set(activeChatIds);
    for (const chatId of this.#watermarks.keys()) {
      if (!active.has(chatId)) this.#watermarks.delete(chatId);
    }
    for (const chatId of this.#lastAttemptAt.keys()) {
      if (!active.has(chatId)) {
        this.#lastAttemptAt.delete(chatId);
        this.#nextPollAt.delete(chatId);
        this.#observedActivity.delete(chatId);
      }
    }
    const intervalFor = (chatId: string): number => {
      const lastActivity = activity?.get(chatId);
      if (lastActivity === undefined || now - lastActivity <= 60 * 60_000) return DEFAULT_INTERVAL_MS;
      return now - lastActivity <= 24 * 60 * 60_000 ? WARM_CHAT_INTERVAL_MS : IDLE_CHAT_INTERVAL_MS;
    };
    const due = activeChatIds.filter((chatId) => {
      const lastActivity = activity?.get(chatId);
      if (lastActivity !== undefined && lastActivity > (this.#observedActivity.get(chatId) ?? -1)) {
        this.#observedActivity.set(chatId, lastActivity);
        this.#nextPollAt.delete(chatId);
      }
      return (this.#nextPollAt.get(chatId) ?? 0) <= now;
    });
    // The existing health monitor requires a successful history probe within
    // 90 seconds. Keep one low-cost probe/minute when every group is idle.
    if (due.length === 0 && activeChatIds.length > 0 && now - this.#lastSuccessfulPollAt >= WARM_CHAT_INTERVAL_MS) {
      due.push([...activeChatIds].sort((a, b) => (this.#lastAttemptAt.get(a) ?? -1) - (this.#lastAttemptAt.get(b) ?? -1))[0]!);
    }
    const maxChatsPerPoll = Math.max(1, this.#options.maxChatsPerPoll ?? DEFAULT_MAX_CHATS_PER_POLL);
    const recent = due.filter((chatId) => intervalFor(chatId) === DEFAULT_INTERVAL_MS)
      .slice(0, Math.min(RECENT_CHATS_PER_POLL, maxChatsPerPoll));
    const priority = new Set(recent);
    const rolling = due.filter((chatId) => !priority.has(chatId))
      .sort((left, right) => (this.#lastAttemptAt.get(left) ?? -1) - (this.#lastAttemptAt.get(right) ?? -1))
      .slice(0, maxChatsPerPoll - recent.length);
    const chatsToPoll = [...recent, ...rolling];
    const results: boolean[] = [];
    let successfulChatCount = 0;
    let failedChatCount = 0;
    let nextChat = 0;
    const workerCount = Math.min(
      chatsToPoll.length,
      Math.max(1, this.#options.maxConcurrentChats ?? DEFAULT_MAX_CONCURRENT_CHATS),
    );
    await Promise.all(Array.from({ length: workerCount }, async () => {
      for (;;) {
        const chatId = chatsToPoll[nextChat];
        nextChat += 1;
        if (chatId === undefined) return;
        const succeeded = await this.#pollChatWithDeadline(chatId, now);
        if (succeeded) {
          this.#nextPollAt.set(chatId, now + intervalFor(chatId));
          this.#lastSuccessfulPollAt = now;
        }
        results.push(succeeded);
        if (succeeded) successfulChatCount += 1;
        else failedChatCount += 1;
        this.#options.onHealth?.({
          checkedAt: this.#now(),
          activeChatCount: activeChatIds.length,
          successfulChatCount,
          failedChatCount,
        });
      }
    }));
    if (activeChatIds.length === 0) {
      this.#options.onHealth?.({ checkedAt: this.#now(), activeChatCount: 0, successfulChatCount: 0, failedChatCount: 0 });
    }
    if (successfulChatCount > 0) this.#historyUnavailableWarned = false;
    if (results.length > 0 && successfulChatCount === 0 && !this.#historyUnavailableWarned) {
      this.#historyUnavailableWarned = true;
      this.#options.warn?.("Feishu message history polling failed; WebSocket delivery remains active");
    }
  }

  async #pollChatWithDeadline(chatId: string, now: number): Promise<boolean> {
    if (this.#inFlightChats.has(chatId)) return false;
    const attempt = Symbol(chatId);
    this.#inFlightChats.set(chatId, attempt);
    const poll = this.#pollChat(chatId, now, attempt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        poll,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Feishu history request timed out")), this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.#inFlightChats.get(chatId) === attempt) this.#inFlightChats.delete(chatId);
    }
  }

  async #pollChat(chatId: string, now: number, attempt: symbol): Promise<void> {
    let watermark = this.#watermarks.get(chatId) ?? this.#startedAt;
    let pageToken: string | undefined;
    const visitedTokens = new Set<string>();
    for (let page = 0; page < MAX_PAGES_PER_CHAT; page += 1) {
      if (!await this.#requestSlot(chatId, attempt)) return;
      if (page === 0) this.#lastAttemptAt.set(chatId, now);
      const response = await this.#options.listMessages({
        chatId,
        startTimeSeconds: String(Math.floor(Math.max(this.#startedAt, watermark - HISTORY_OVERLAP_MS) / 1_000)),
        endTimeSeconds: String(Math.floor(now / 1_000)),
        ...(pageToken === undefined ? {} : { pageToken }),
      });
      if (!this.#accepting || this.#inFlightChats.get(chatId) !== attempt) return;
      for (const item of response.items) {
        const createdAt = Number(item.create_time);
        if (!this.#accepting || createdAt < this.#startedAt || createdAt > now) continue;
        if (Number.isFinite(createdAt)) watermark = Math.max(watermark, createdAt);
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
        let delivered = message;
        if (typeof item.parent_id === "string" && item.parent_id.length > 0 && this.#options.resolveQuotedMessage !== undefined) {
          try {
            const quotedText = await this.#options.resolveQuotedMessage(item.parent_id);
            if (quotedText !== null && quotedText.trim().length > 0) {
              delivered = { ...message, text: prependQuotedFeishuMessage(message.text, quotedText) };
            }
          } catch {
            // History fallback keeps the current input when quote lookup fails.
          }
        }
        await this.#options.onMessage(delivered);
        if (!this.#accepting || this.#inFlightChats.get(chatId) !== attempt) return;
        this.#seen.set(message.messageId, message.createdAt);
      }
      if (!response.hasMore || response.pageToken === undefined || visitedTokens.has(response.pageToken)) break;
      visitedTokens.add(response.pageToken);
      pageToken = response.pageToken;
    }
    this.#watermarks.set(chatId, watermark);
  }

  async #requestSlot(chatId: string, attempt: symbol): Promise<boolean> {
    while (this.#accepting && this.#inFlightChats.get(chatId) === attempt) {
      // Rate accounting uses wall time, independently of the scheduler's
      // activity clock. Every page passes here, not just each group's first.
      const now = Date.now();
      while (this.#requestStarts.length > 0 && this.#requestStarts[0]! <= now - 1_000) this.#requestStarts.shift();
      if (this.#requestStarts.length < MAX_REQUESTS_PER_SECOND) {
        this.#requestStarts.push(now);
        return true;
      }
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, this.#requestStarts[0]! + 1_000 - now); timer.unref?.(); });
    }
    return false;
  }
}

export function createOfficialFeishuHistoryApi(
  client: Pick<Client, "request"> | Pick<Client, "im">,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): {
  listMessages(input: FeishuHistoryQuery): Promise<FeishuHistoryPage>;
} {
  return {
    async listMessages(input) {
      const params = {
          container_id_type: "chat",
          container_id: input.chatId,
          start_time: input.startTimeSeconds,
          end_time: input.endTimeSeconds,
          sort_type: "ByCreateTimeAsc" as const,
          page_size: 50,
          ...(input.pageToken === undefined ? {} : { page_token: input.pageToken }),
      };
      const response = "request" in client
        ? await client.request({
            method: "GET",
            url: "open-apis/im/v1/messages",
            timeout: requestTimeoutMs,
            params,
          }) as {
            code?: number;
            data?: { items?: FeishuHistoryItem[]; has_more?: boolean; page_token?: string };
          }
        : await client.im.v1.message.list({ params }) as {
        code?: number;
        data?: { items?: FeishuHistoryItem[]; has_more?: boolean; page_token?: string };
      };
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

export function createOfficialFeishuQuotedMessageResolver(client: Pick<Client, "im">): (messageId: string) => Promise<string | null> {
  return async (messageId) => {
    const response = await client.im.v1.message.get({
      path: { message_id: messageId },
      params: { user_id_type: "open_id", card_msg_content_type: "user_card_content" },
    });
    if (response.code !== undefined && response.code !== 0) {
      throw new Error(`Feishu quoted message lookup failed (${response.code})`);
    }
    const item = response.data?.items?.[0];
    return item === undefined ? null : quotedMessageText(item);
  };
}
