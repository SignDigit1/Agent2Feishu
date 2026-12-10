import type { InboundFeishuAttachment, InboundFeishuMessage } from "@codex-feishu/core/contracts";
import {
  EventDispatcher,
  LoggerLevel,
  WSClient,
  normalize,
  normalizeCardAction,
  type NormalizedMessage,
  type RawMessageEvent,
  type ResourceDescriptor,
} from "@larksuiteoapi/node-sdk";

import { admitMessage, type ActiveChatMappingLookup } from "./policy.js";
import { feishuHttpInstance, feishuHttpsAgent } from "./network.js";

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1_000;

export type FeishuChannelTransportEvent = "message" | "cardAction" | "botLeave";
export type FeishuChannelStatusEvent = "reconnecting" | "reconnected" | "error";
type Listener = (payload: unknown) => unknown | Promise<unknown>;

export interface FeishuChannelTransport {
  register(event: FeishuChannelTransportEvent, listener: Listener): void;
  on(event: FeishuChannelStatusEvent, listener: Listener): void;
  start(): Promise<void>;
  stop?(): Promise<void> | void;
}

export interface FeishuCardAction {
  eventId: string;
  chatId: string;
  messageId: string;
  /** One-time token supplied by Feishu for replacing the interacted card. */
  updateToken?: string;
  operatorOpenId: string;
  action: unknown;
  createdAt: number;
}

export interface FeishuBotLeave {
  eventId: string;
  chatId: string;
  operatorOpenId: string;
  createdAt: number;
}

export type FeishuConnectionStatus =
  | { type: "reconnecting"; attempt?: number }
  | { type: "reconnected" }
  | { type: "error"; error: unknown };

export class FeishuDedupCollisionError extends Error {
  readonly code = "dedup_collision";

  constructor() {
    super("Feishu dedup keys belong to different delivery attempts");
    this.name = "FeishuDedupCollisionError";
  }
}

export interface FeishuChannelHandlers {
  message?: (message: InboundFeishuMessage) => void | Promise<void>;
  cardAction?: (action: FeishuCardAction) => unknown | Promise<unknown>;
  botLeave?: (event: FeishuBotLeave) => void | Promise<void>;
  connectionStatus?: (status: FeishuConnectionStatus) => void;
}

export interface FeishuChannelAdapterOptions {
  appId: string;
  appSecret: string;
  ownerOpenId: string;
  botOpenId: string;
  mappingLookup: ActiveChatMappingLookup;
  handlers?: FeishuChannelHandlers;
  now?: () => number;
  resolveQuotedMessage?(messageId: string): Promise<string | null>;
  normalizeMessage?: typeof normalize;
  transportFactory?: (credentials: { appId: string; appSecret: string }) => FeishuChannelTransport;
}

export function prependQuotedFeishuMessage(text: string, quotedText: string): string {
  const quote = quotedText.trim().split(/\r?\n/u).map((line) => `> ${line}`).join("\n");
  const current = text.trim();
  return current.length === 0
    ? `引用的飞书消息：\n${quote}`
    : `引用的飞书消息：\n${quote}\n\n当前输入：\n${current}`;
}

interface EventEnvelope {
  header?: Record<string, unknown>;
  event?: Record<string, unknown>;
}

interface InFlightDeliveryClaim {
  state: "in-flight";
  token: symbol;
  aliases: Set<string>;
  completion: Promise<void>;
}

interface CompletedDeliveryClaim {
  state: "completed";
  token: symbol;
  aliases: Set<string>;
  expiresAt: number;
}

type DeliveryClaim = InFlightDeliveryClaim | CompletedDeliveryClaim;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapEvent(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  const envelope = payload as EventEnvelope;
  if (isRecord(envelope.event)) {
    return { ...(isRecord(envelope.header) ? envelope.header : {}), ...envelope.event };
  }
  return payload;
}

function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function timestamp(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value.trim() === "") return Number.NaN;
  return Number(value);
}

function eventIdOf(raw: Record<string, unknown>): string | null {
  return requiredString(raw.event_id);
}

function attachmentFromResource(resource: ResourceDescriptor): InboundFeishuAttachment | null {
  if (resource.type === "image") {
    return {
      fileKey: resource.fileKey,
      name: resource.fileName ?? "image",
      mimeType: "image/*",
      sizeBytes: null,
    };
  }
  if (resource.type === "file") {
    return {
      fileKey: resource.fileKey,
      name: resource.fileName ?? "file",
      mimeType: null,
      sizeBytes: null,
    };
  }
  return null;
}

function isUnsupportedMessage(message: NormalizedMessage): boolean {
  return (
    message.rawContentType === "audio" ||
    message.rawContentType === "media" ||
    message.rawContentType === "video" ||
    message.rawContentType === "sticker" ||
    message.resources.some((resource) => !attachmentFromResource(resource))
  );
}

class OfficialFeishuChannelTransport implements FeishuChannelTransport {
  readonly #dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error });
  readonly #statusListeners = new Map<FeishuChannelStatusEvent, Listener>();
  readonly #client: WSClient;

  constructor(credentials: { appId: string; appSecret: string }) {
    this.#client = new WSClient({
      ...credentials,
      httpInstance: feishuHttpInstance,
      agent: feishuHttpsAgent,
      loggerLevel: LoggerLevel.error,
      onReconnecting: () => {
        const attempt = this.#client.getConnectionStatus().reconnectAttempts;
        void this.#statusListeners.get("reconnecting")?.({ attempt });
      },
      onReconnected: () => {
        void this.#statusListeners.get("reconnected")?.({});
      },
      onError: (error) => {
        void this.#statusListeners.get("error")?.(error);
      },
    });
  }

  register(event: FeishuChannelTransportEvent, listener: Listener): void {
    if (event === "message") {
      this.#dispatcher.register({ "im.message.receive_v1": listener });
    } else if (event === "cardAction") {
      this.#dispatcher.register({ "card.action.trigger": listener });
    } else {
      this.#dispatcher.register({ "im.chat.member.bot.deleted_v1": listener });
    }
  }

  on(event: FeishuChannelStatusEvent, listener: Listener): void {
    this.#statusListeners.set(event, listener);
  }

  async start(): Promise<void> {
    await this.#client.start({ eventDispatcher: this.#dispatcher });
  }

  /** SDK 1.73.0 exposes synchronous WSClient.close({ force? }). */
  stop(): void {
    // SDK close is best-effort after a failed/partial startup; adapter-level
    // fake transports still surface close failures for aggregation tests.
    try {
      this.#client.close({});
    } catch {
      // The websocket is already no longer accepted by the adapter.
    }
  }
}

export class FeishuChannelAdapter {
  readonly #options: FeishuChannelAdapterOptions;
  readonly #transport: FeishuChannelTransport;
  readonly #now: () => number;
  readonly #deliveryClaims = new Map<string, DeliveryClaim>();
  readonly #chatTails = new Map<string, Promise<void>>();
  readonly #callbacks = new Set<Promise<unknown>>();
  #connectPromise: Promise<void> | undefined;
  #accepting = true;
  #closePromise: Promise<void> | undefined;

  constructor(options: FeishuChannelAdapterOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#transport = (options.transportFactory ?? ((credentials) => new OfficialFeishuChannelTransport(credentials)))({
      appId: options.appId,
      appSecret: options.appSecret,
    });
  }

  connect(): Promise<void> {
    this.#connectPromise ??= this.#connect();
    return this.#connectPromise;
  }

  async close(): Promise<void> {
    this.#closePromise ??= this.#close();
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    // Make callback delivery a no-op before closing the SDK socket, then
    // drain only work admitted before this point.
    this.#accepting = false;
    let stop: Promise<void | undefined>;
    try {
      stop = Promise.resolve(this.#transport.stop?.());
    } catch (error) {
      stop = Promise.reject(error);
    }
    // Callbacks are registered at transport entry, before asynchronous
    // normalize. Keep draining until the fixed callback set settles.
    const results = await Promise.allSettled([stop, ...this.#callbacks]);
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) throw new AggregateError(failures, "Feishu channel close failed");
  }

  async #connect(): Promise<void> {
    this.#transport.register("message", (payload) => this.#trackCallback(() => this.#onMessage(payload)));
    this.#transport.register("cardAction", (payload) => this.#trackCallback(() => this.#onCardAction(payload)));
    this.#transport.register("botLeave", (payload) => this.#trackCallback(() => this.#onBotLeave(payload)));
    this.#transport.on("reconnecting", (payload) => {
      const attempt = isRecord(payload) && typeof payload.attempt === "number" ? payload.attempt : undefined;
      this.#options.handlers?.connectionStatus?.({ type: "reconnecting", attempt });
    });
    this.#transport.on("reconnected", () => {
      this.#options.handlers?.connectionStatus?.({ type: "reconnected" });
    });
    this.#transport.on("error", (error) => {
      this.#options.handlers?.connectionStatus?.({ type: "error", error });
    });
    await this.#transport.start();
  }

  #trackCallback<T>(callback: () => Promise<T>): Promise<T | undefined> {
    if (!this.#accepting) return Promise.resolve(undefined);
    const work = callback();
    this.#callbacks.add(work);
    void work.finally(() => this.#callbacks.delete(work)).catch(() => undefined);
    return work;
  }

  async #onMessage(payload: unknown): Promise<void> {
    if (!this.#accepting) return;
    const raw = unwrapEvent(payload);
    if (raw === null) return;
    const eventId = eventIdOf(raw);
    if (eventId === null || !isRecord(raw.sender) || !isRecord(raw.message)) return;

    let normalized: NormalizedMessage;
    try {
      normalized = await (this.#options.normalizeMessage ?? normalize)(raw as unknown as RawMessageEvent, {
        botIdentity: { openId: this.#options.botOpenId, name: "Codex" },
        stripBotMentions: true,
      });
    } catch {
      return;
    }
    if (normalized.chatType !== "group" || isUnsupportedMessage(normalized)) return;

    const message: InboundFeishuMessage = {
      eventId,
      messageId: normalized.messageId,
      chatId: normalized.chatId,
      senderOpenId: normalized.senderId,
      text:
        normalized.rawContentType === "image" || normalized.rawContentType === "file"
          ? ""
          : normalized.content.trim(),
      mentionedBot: normalized.mentionedBot,
      createdAt: normalized.createTime,
      attachments: normalized.resources.flatMap((resource) => {
        const attachment = attachmentFromResource(resource);
        return attachment === null ? [] : [attachment];
      }),
    };
    const admission = admitMessage(message, {
      ownerOpenId: this.#options.ownerOpenId,
      botOpenId: this.#options.botOpenId,
      mappingLookup: this.#options.mappingLookup,
      now: this.#now(),
      maxAgeMs: TWELVE_HOURS_MS,
    });
    if (!admission.accepted) return;
    const parentMessageId = requiredString(raw.message.parent_id);
    if (parentMessageId !== null) message.parentMessageId = parentMessageId;
    if (parentMessageId !== null && this.#options.resolveQuotedMessage !== undefined) {
      try {
        const quotedText = await this.#options.resolveQuotedMessage(parentMessageId);
        if (quotedText !== null && quotedText.trim().length > 0) {
          message.text = prependQuotedFeishuMessage(message.text, quotedText);
        }
      } catch {
        // Quoted-message context is best-effort; current input must still arrive.
      }
    }
    await this.#dispatchOnce([`event:${eventId}`, `message:${message.messageId}`], message.chatId, async () => {
      await this.#options.handlers?.message?.(message);
    });
  }

  async #onCardAction(payload: unknown): Promise<unknown> {
    if (!this.#accepting) return;
    const raw = unwrapEvent(payload);
    if (raw === null) return;
    const eventId = eventIdOf(raw);
    const normalized = normalizeCardAction(raw);
    const createdAt = timestamp(raw.create_time);
    const normalizedValue = normalized?.action.value;
    const rawAction = isRecord(raw.action) ? raw.action : {};
    const updateToken = requiredString(raw.token);
    const formValue = isRecord(rawAction.form_value) ? rawAction.form_value : null;
    const option = requiredString(normalized?.action.option);
    const actionValue = isRecord(normalizedValue)
      ? {
          ...normalizedValue,
          ...(option === null ? {} : { option }),
          ...(formValue === null ? {} : formValue),
        }
      : normalizedValue;
    const isManualTaskCreation = isRecord(actionValue) && actionValue.action === "manual-task-create";
    if (
      eventId === null ||
      normalized === null ||
      normalized.operator.openId !== this.#options.ownerOpenId ||
      (this.#options.mappingLookup.findActiveThreadByChatId(normalized.chatId) === null && !isManualTaskCreation) ||
      this.#isStale(createdAt)
    ) {
      return;
    }
    let response: unknown;
    const dispatch = () => this.#dispatchOnce([`event:${eventId}`], normalized.chatId, async () => {
      response = await this.#options.handlers?.cardAction?.({
        eventId,
        chatId: normalized.chatId,
        messageId: normalized.messageId,
        ...(updateToken === null ? {} : { updateToken }),
        operatorOpenId: normalized.operator.openId,
        action: actionValue,
        createdAt,
      });
    });
    if (isRecord(actionValue) && actionValue.action === "stop") {
      // Acknowledge the click before IPC/network work. The interaction-token
      // update commits the result asynchronously; waiting here keeps Feishu's
      // interaction open while the handler tries to replace the same card.
      const work = this.#trackCallback(dispatch);
      void work.catch((error) => this.#options.handlers?.connectionStatus?.({ type: "error", error }));
      return;
    }
    await dispatch();
    return response;
  }

  async #onBotLeave(payload: unknown): Promise<void> {
    if (!this.#accepting) return;
    const raw = unwrapEvent(payload);
    if (raw === null) return;
    const eventId = eventIdOf(raw);
    const chatId = requiredString(raw.chat_id);
    const operatorId = isRecord(raw.operator_id) ? requiredString(raw.operator_id.open_id) : null;
    const createdAt = timestamp(raw.create_time);
    if (
      eventId === null ||
      chatId === null ||
      operatorId === null ||
      this.#options.mappingLookup.findActiveThreadByChatId(chatId) === null ||
      this.#isStale(createdAt)
    ) {
      return;
    }
    await this.#dispatchOnce([`event:${eventId}`], chatId, async () => {
      await this.#options.handlers?.botLeave?.({
        eventId,
        chatId,
        operatorOpenId: operatorId,
        createdAt,
      });
    });
  }

  #isStale(createdAt: number): boolean {
    return !Number.isFinite(createdAt) || createdAt <= 0 || this.#now() - createdAt > TWELVE_HOURS_MS;
  }

  #dispatchOnce(keys: string[], chatId: string, task: () => Promise<void>): Promise<void> {
    const now = this.#now();
    for (const [key, claim] of this.#deliveryClaims) {
      if (claim.state === "completed" && claim.expiresAt <= now) {
        this.#deliveryClaims.delete(key);
      }
    }

    const existingByToken = new Map<symbol, DeliveryClaim>();
    for (const key of keys) {
      const claim = this.#deliveryClaims.get(key);
      if (claim !== undefined) existingByToken.set(claim.token, claim);
    }
    if (existingByToken.size > 1) return Promise.reject(new FeishuDedupCollisionError());
    const existing = existingByToken.values().next().value as DeliveryClaim | undefined;
    if (existing !== undefined) {
      for (const key of keys) {
        if (!this.#deliveryClaims.has(key)) {
          this.#deliveryClaims.set(key, existing);
          existing.aliases.add(key);
        }
      }
      return existing.state === "completed" ? Promise.resolve() : existing.completion;
    }

    const token = Symbol("delivery-attempt");
    let resolveCompletion!: () => void;
    let rejectCompletion!: (reason: unknown) => void;
    const completion = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    const claim: InFlightDeliveryClaim = {
      state: "in-flight",
      token,
      aliases: new Set(keys),
      completion,
    };
    for (const key of keys) this.#deliveryClaims.set(key, claim);

    void this.#serialize(chatId, task).then(
      () => {
        const completed: CompletedDeliveryClaim = {
          state: "completed",
          token,
          aliases: claim.aliases,
          expiresAt: this.#now() + TWELVE_HOURS_MS,
        };
        for (const key of claim.aliases) {
          if (this.#deliveryClaims.get(key)?.token === token) {
            this.#deliveryClaims.set(key, completed);
          }
        }
        resolveCompletion();
      },
      (error: unknown) => {
        for (const key of claim.aliases) {
          if (this.#deliveryClaims.get(key)?.token === token) {
            this.#deliveryClaims.delete(key);
          }
        }
        rejectCompletion(error);
      },
    );
    return completion;
  }

  async #serialize(chatId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.#chatTails.get(chatId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.#chatTails.set(chatId, current);
    try {
      await current;
    } finally {
      if (this.#chatTails.get(chatId) === current) this.#chatTails.delete(chatId);
    }
  }
}
