import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { ReplyState } from "@codex-feishu/core/contracts";
import { redactForFeishu, redactSecretsForFeishu } from "@codex-feishu/core/redaction";
import { splitMarkdownByBudget } from "@codex-feishu/core/split-markdown";
import type { Client } from "@larksuiteoapi/node-sdk";

import {
  REPLY_BODY_ELEMENT_ID,
  renderReplyCard,
  sanitizeReplyMarkdown,
  type ReplyCard,
  type ReplyCardFooter,
} from "./reply-card.js";

export const REPLY_TRANSPORT_BUDGET_BYTES = 30_000;
const UPDATE_INTERVAL_MS = 500;
const INITIAL_MARKDOWN_BUDGET = 28_000;

interface CardCreateEnvelope {
  data: { type: "card_json"; data: string };
}

interface CardUpdateEnvelope {
  path: { card_id: string };
  data: {
    card: { type: "card_json"; data: string };
    sequence: number;
    uuid: string;
  };
}

interface CardContentEnvelope {
  path: { card_id: string; element_id: string };
  data: { content: string; sequence: number; uuid: string };
}

interface CardSettingsEnvelope {
  path: { card_id: string };
  data: { settings: string; sequence: number; uuid: string };
}

interface MessageReplyEnvelope {
  path: { message_id: string };
  data: {
    msg_type: "interactive" | "post";
    content: string;
    reply_in_thread: false;
    uuid?: string;
  };
}

interface MessageCreateEnvelope {
  data: {
    receive_id: string;
    msg_type: "interactive" | "post";
    content: string;
    uuid?: string;
  };
  params: { receive_id_type: "chat_id" };
}

export type ReplyTransportRequest =
  | { operation: "card.create"; envelope: CardCreateEnvelope }
  | { operation: "card.update"; envelope: CardUpdateEnvelope }
  | { operation: "cardElement.content"; envelope: CardContentEnvelope }
  | { operation: "card.settings"; envelope: CardSettingsEnvelope }
  | { operation: "message.reply"; envelope: MessageReplyEnvelope }
  | { operation: "message.create"; envelope: MessageCreateEnvelope };

export interface ReplyTransportResponse {
  cardId?: string;
  messageId?: string;
}

export interface ReplyTransport {
  request(request: ReplyTransportRequest): Promise<ReplyTransportResponse>;
}

export interface ReplyRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  jitter?: () => number;
}

function retryableTransportError(error: unknown): boolean {
  const value = isRecord(error) ? error : {};
  const responseStatus = nestedProperty(error, ["response", "status"]);
  const code = value.code ?? nestedProperty(error, ["response", "data", "code"]);
  return code === "rate_limited" || code === "unknown" || code === "ECONNRESET" || code === "ETIMEDOUT" ||
    code === "ECONNABORTED" || value.status === 429 || responseStatus === 429;
}

/** Retries only transient, UUID-fenced reply mutations with bounded exponential backoff. */
export function createRetryingReplyTransport(transport: ReplyTransport, options: ReplyRetryOptions = {}): ReplyTransport {
  const maxAttempts = options.maxAttempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const jitter = options.jitter ?? Math.random;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new Error("maxAttempts must be between 1 and 5");
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) throw new Error("baseDelayMs must be non-negative");
  return {
    async request(request) {
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          return await transport.request(request);
        } catch (error) {
          lastError = error;
          const retrySafe = request.operation !== "card.create" &&
            (request.operation !== "message.reply" && request.operation !== "message.create" ||
              typeof request.envelope.data.uuid === "string");
          if (attempt === maxAttempts || !retrySafe || !retryableTransportError(error)) throw error;
          const exponential = baseDelayMs * (2 ** (attempt - 1));
          const delay = Math.floor(exponential + exponential * 0.25 * Math.max(0, Math.min(1, jitter())));
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay);
            timer.unref?.();
          });
        }
      }
      throw lastError;
    },
  };
}

export type CardKitFallbackReason = "schema" | "permission" | "unsupported-client";

export class CardKitFallbackError extends Error {
  constructor(
    readonly reason: CardKitFallbackReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CardKitFallbackError";
  }
}

export class ReplyTransportBudgetError extends Error {
  constructor(readonly bytes: number) {
    super(`Feishu transport envelope is ${bytes} bytes; limit is ${REPLY_TRANSPORT_BUDGET_BYTES}`);
    this.name = "ReplyTransportBudgetError";
  }
}

export class FeishuReplyApiError extends Error {
  constructor(
    readonly operation: ReplyTransportRequest["operation"],
    readonly code: number,
    message: string,
  ) {
    super(`${operation} failed (${code}): ${message}`);
    this.name = "FeishuReplyApiError";
  }
}

export interface ReplyStreamOptions {
  transport: ReplyTransport;
  sourceMessageId: string | null;
  chatId?: string;
  footer?: ReplyCardFooter;
  initialState?: ReplyState;
  replyUuid?: string;
  existingCards?: Array<{ cardId: string; messageId: string }>;
  reservedCards?: Array<{ chunkIndex: number; cardId: string }>;
  onCardReserved?(input: { chunkIndex: number; cardId: string }): Promise<void> | void;
  onCardVisible?(input: { chunkIndex: number; cardId: string; messageId: string }): Promise<void> | void;
  claimSequence?(cardId: string): number;
  enqueueCardMutation?(cardId: string, operation: () => Promise<void>): Promise<void>;
  processDisplayMode?: "off" | "compact" | "detailed";
}

export interface ReplyProcessUpdate {
  summary?: string;
  summaryDelta?: string;
  stage?: string;
}

export interface ReplyFinishOptions {
  mentionOpenId?: string;
}

type TerminalReplyState = "completed" | "failed" | "interrupted";

interface CardSlot {
  cardId: string;
  messageId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nestedProperty(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) current = isRecord(current) ? current[key] : undefined;
  return current;
}

function fallbackReason(error: unknown): CardKitFallbackReason | null {
  if (error instanceof CardKitFallbackError) return error.reason;
  const explicit = isRecord(error) ? error.fallbackReason ?? error.reason : undefined;
  if (explicit === "schema" || explicit === "permission" || explicit === "unsupported-client") return explicit;

  const status = isRecord(error) ? error.status ?? nestedProperty(error, ["response", "status"]) : undefined;
  const businessCode = nestedProperty(error, ["response", "data", "code"]);
  const code = businessCode ?? (isRecord(error) ? error.code : undefined);
  const responseMessage = nestedProperty(error, ["response", "data", "msg"]);
  const message = [
    error instanceof Error ? error.message : isRecord(error) && typeof error.msg === "string" ? error.msg : "",
    typeof responseMessage === "string" ? responseMessage : "",
  ]
    .filter(Boolean)
    .join(": ");
  if (status === 401 || status === 403 || code === 99991663 || /permission|forbidden|unauthori[sz]ed/iu.test(message)) {
    return "permission";
  }
  if (/unsupported(?:-|\s)*client|client(?:-|\s)*(?:version|unsupported)/iu.test(message)) {
    return "unsupported-client";
  }
  if (code === 230099 || /card(?:kit)?[^\n]*(?:schema|json)[^\n]*(?:invalid|error)|invalid[^\n]*(?:schema|card json)/iu.test(message)) {
    return "schema";
  }
  return null;
}

function terminal(state: ReplyState): state is TerminalReplyState {
  return state === "completed" || state === "failed" || state === "interrupted";
}

function uuid(kind: string, cardId: string, sequence: number): string {
  return createHash("sha256").update(`${kind}:${cardId}:${sequence}`).digest("hex").slice(0, 50);
}

function createEnvelope(card: ReplyCard): CardCreateEnvelope {
  return { data: { type: "card_json", data: JSON.stringify(card) } };
}

function updateEnvelope(cardId: string, card: ReplyCard, sequence: number): CardUpdateEnvelope {
  return {
    path: { card_id: cardId },
    data: {
      card: { type: "card_json", data: JSON.stringify(card) },
      sequence,
      uuid: uuid("update", cardId, sequence),
    },
  };
}

function contentEnvelope(cardId: string, content: string, sequence: number): CardContentEnvelope {
  return {
    path: { card_id: cardId, element_id: REPLY_BODY_ELEMENT_ID },
    data: { content, sequence, uuid: uuid("content", cardId, sequence) },
  };
}

function interactiveReplyEnvelope(sourceMessageId: string, cardId: string, replyUuid?: string): MessageReplyEnvelope {
  return {
    path: { message_id: sourceMessageId },
    data: {
      msg_type: "interactive",
      content: JSON.stringify({ type: "card", data: { card_id: cardId } }),
      reply_in_thread: false,
      ...(replyUuid === undefined ? {} : { uuid: replyUuid }),
    },
  };
}

function interactiveCreateEnvelope(chatId: string, cardId: string, replyUuid?: string): MessageCreateEnvelope {
  return {
    data: {
      receive_id: chatId,
      msg_type: "interactive",
      content: JSON.stringify({ type: "card", data: { card_id: cardId } }),
      ...(replyUuid === undefined ? {} : { uuid: replyUuid }),
    },
    params: { receive_id_type: "chat_id" },
  };
}

function postReplyEnvelope(sourceMessageId: string, title: string, markdown: string, replyUuid?: string): MessageReplyEnvelope {
  return {
    path: { message_id: sourceMessageId },
    data: {
      msg_type: "post",
      content: JSON.stringify({
        zh_cn: { title, content: [[{ tag: "md", text: markdown }]] },
      }),
      reply_in_thread: false,
      ...(replyUuid === undefined ? {} : { uuid: replyUuid }),
    },
  };
}

function postCreateEnvelope(chatId: string, title: string, markdown: string, replyUuid?: string): MessageCreateEnvelope {
  return {
    data: {
      receive_id: chatId,
      msg_type: "post",
      content: JSON.stringify({
        zh_cn: { title, content: [[{ tag: "md", text: markdown }]] },
      }),
      ...(replyUuid === undefined ? {} : { uuid: replyUuid }),
    },
    params: { receive_id_type: "chat_id" },
  };
}

function envelopeBytes(envelope: unknown): number {
  return Buffer.byteLength(JSON.stringify(envelope));
}

function titleForChunk(index: number, total: number): string {
  return total === 1 ? "Codex 回复" : `Codex 回复 ${index + 1}/${total}`;
}

function closeUnclosedFence(markdown: string): string {
  let open: { character: "`" | "~"; length: number } | null = null;
  for (const line of markdown.split(/\r?\n/u)) {
    if (open === null) {
      const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
      const marker = match?.[1] ?? "";
      const character = marker[0];
      if (
        (character === "`" || character === "~") &&
        !(character === "`" && (match?.[2] ?? "").includes("`"))
      ) {
        open = { character, length: marker.length };
      }
      continue;
    }

    const escaped = open.character === "`" ? "`" : "~";
    if (new RegExp(`^ {0,3}${escaped}{${open.length},}[ \\t]*$`, "u").test(line)) open = null;
  }
  return open === null ? markdown : `${markdown}\n${open.character.repeat(open.length)}`;
}

function splitToFit(
  markdown: string,
  fits: (chunk: string, index: number, total: number) => boolean,
): string[] {
  if (markdown.length === 0) return [""];
  const balancedMarkdown = closeUnclosedFence(markdown);
  let budget = Math.min(INITIAL_MARKDOWN_BUDGET, Math.max(1, Buffer.byteLength(balancedMarkdown)));
  while (budget > 0) {
    const chunks = splitMarkdownByBudget(balancedMarkdown, budget);
    if (chunks.every((chunk, index) => fits(chunk, index, chunks.length))) return chunks;
    const reduced = Math.floor(budget * 0.8);
    budget = reduced < budget ? reduced : budget - 1;
  }
  throw new ReplyTransportBudgetError(Buffer.byteLength(markdown));
}

function successfulResponse(
  operation: ReplyTransportRequest["operation"],
  response: unknown,
): Record<string, unknown> {
  if (!isRecord(response)) throw new Error(`${operation} returned an invalid response`);
  if (response.code !== undefined && typeof response.code !== "number") {
    throw new Error(`${operation} returned a malformed code`);
  }
  if (typeof response.code === "number" && response.code !== 0) {
    const message = typeof response.msg === "string" ? response.msg : "unknown error";
    const apiError = new FeishuReplyApiError(operation, response.code, message);
    if (operation.startsWith("card") || operation.startsWith("cardElement")) {
      const reason = fallbackReason(apiError);
      if (reason !== null) throw new CardKitFallbackError(reason, apiError.message, { cause: apiError });
    }
    throw apiError;
  }
  return response;
}

export function createOfficialReplyTransport(client: Pick<Client, "cardkit" | "im">): ReplyTransport {
  return {
    async request(request) {
      switch (request.operation) {
        case "card.create": {
          const response = successfulResponse(request.operation, await client.cardkit.v1.card.create(request.envelope));
          const cardId = isRecord(response.data) ? response.data.card_id : undefined;
          if (typeof cardId !== "string" || cardId.length === 0) throw new Error("card.create returned no card_id");
          return { cardId };
        }
        case "card.update":
          successfulResponse(request.operation, await client.cardkit.v1.card.update(request.envelope));
          return {};
        case "cardElement.content":
          successfulResponse(request.operation, await client.cardkit.v1.cardElement.content(request.envelope));
          return {};
        case "card.settings":
          successfulResponse(request.operation, await client.cardkit.v1.card.settings(request.envelope));
          return {};
        case "message.reply": {
          const response = successfulResponse(request.operation, await client.im.v1.message.reply(request.envelope));
          const messageId = isRecord(response.data) ? response.data.message_id : undefined;
          if (typeof messageId !== "string" || messageId.length === 0) {
            throw new Error("message.reply returned no message_id");
          }
          return { messageId };
        }
        case "message.create": {
          const response = successfulResponse(request.operation, await client.im.v1.message.create(request.envelope));
          const messageId = isRecord(response.data) ? response.data.message_id : undefined;
          if (typeof messageId !== "string" || messageId.length === 0) {
            throw new Error("message.create returned no message_id");
          }
          return { messageId };
        }
      }
    },
  };
}

export class ReplyStream {
  readonly #transport: ReplyTransport;
  readonly #sourceMessageId: string | null;
  readonly #chatId: string | null;
  readonly #replyUuid: string | undefined;
  readonly #reservedCards: Map<number, string>;
  readonly #onCardReserved: ReplyStreamOptions["onCardReserved"];
  readonly #onCardVisible: ReplyStreamOptions["onCardVisible"];
  readonly #claimSequence: ReplyStreamOptions["claimSequence"];
  readonly #enqueueCardMutation: ReplyStreamOptions["enqueueCardMutation"];
  #footer: ReplyCardFooter;
  #state: ReplyState;
  #rawBody = "";
  #cards: CardSlot[];
  #chunks = [""];
  #sequence = 0;
  #tail: Promise<void> = Promise.resolve();
  #startPromise: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #dirty = false;
  #fallback = false;
  #fallbackPosted = false;
  #finished = false;
  #terminalPromise: Promise<void> | undefined;
  #lastMutationAt: number | undefined;
  #terminalMentionOpenId: string | undefined;
  #stopTurnId: string | undefined;
  #redactionMode: "default" | "secrets-only" = "default";
  #terminalTitle: string | undefined;
  readonly #processDisplayMode: "off" | "compact" | "detailed";
  #processSummary = "";
  #processStages: string[] = [];
  #processTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: ReplyStreamOptions) {
    this.#transport = options.transport;
    if (options.sourceMessageId !== null && options.sourceMessageId.trim().length === 0) {
      throw new Error("sourceMessageId must be non-empty or null");
    }
    if (options.sourceMessageId === null && (options.chatId === undefined || options.chatId.trim().length === 0)) {
      throw new Error("chatId is required for a standalone reply");
    }
    this.#sourceMessageId = options.sourceMessageId;
    this.#chatId = options.sourceMessageId === null ? options.chatId!.trim() : null;
    this.#replyUuid = options.replyUuid;
    this.#reservedCards = new Map(options.reservedCards?.map((card) => [card.chunkIndex, card.cardId]));
    this.#onCardReserved = options.onCardReserved;
    this.#onCardVisible = options.onCardVisible;
    this.#claimSequence = options.claimSequence;
    this.#enqueueCardMutation = options.enqueueCardMutation;
    this.#cards = options.existingCards?.map((card) => ({ ...card })) ?? [];
    this.#footer = options.footer ?? {};
    this.#state = options.initialState ?? "processing";
    this.#processDisplayMode = options.processDisplayMode ?? "compact";
  }

  start(): Promise<void> {
    this.#startPromise ??= this.#enqueue(async () => {
      if (this.#cards.length > 0) return;
      const card = renderReplyCard({ state: this.#state, body: "", footer: this.#footer, streamingMode: true, stopTurnId: this.#stopTurnId, redactionMode: this.#redactionMode, process: this.#process() });
      try {
        await this.#createAndReply(card);
      } catch (error) {
        if (fallbackReason(error) === null) throw error;
        this.#fallback = true;
      }
    });
    return this.#startPromise;
  }

  async append(delta: string): Promise<void> {
    if (this.#finished) throw new Error("Reply stream is already finished");
    await this.start();
    if (delta.length === 0) return;
    this.#rawBody += delta;
    this.#dirty = true;
    if (!this.#fallback && this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        void this.#enqueue(() => this.#flushBody());
      }, UPDATE_INTERVAL_MS);
    }
  }

  async setStatus(state: ReplyState, footer?: Partial<ReplyCardFooter>): Promise<void> {
    if (this.#finished) return;
    if (terminal(state)) return this.#finish(state, footer);
    if (this.#processTimer !== undefined) {
      clearTimeout(this.#processTimer);
      this.#processTimer = undefined;
    }
    this.#state = state;
    this.#footer = { ...this.#footer, ...footer };
    if (this.#startPromise === undefined && this.#cards.length === 0) {
      await this.start();
      return;
    }
    const started = this.start();
    await this.#enqueue(async () => {
      await started;
      await this.#flushBody();
      if (!this.#fallback) await this.#replaceCards();
    });
  }

  async updateProcess(update: ReplyProcessUpdate): Promise<void> {
    if (this.#finished || this.#processDisplayMode === "off") return;
    if (typeof update.summaryDelta === "string" && update.summaryDelta.length > 0) {
      this.#processSummary += update.summaryDelta;
    }
    if (typeof update.summary === "string") this.#processSummary = update.summary;
    if (typeof update.stage === "string" && update.stage.trim().length > 0) {
      const stage = update.stage.trim();
      if (this.#processStages.at(-1) !== stage) this.#processStages.push(stage);
    }
    // Fold process details into the first visible card when it has not been
    // created yet instead of creating an empty card and immediately patching it.
    if (this.#startPromise === undefined && this.#cards.length === 0) return;
    await this.start();
    if (this.#processTimer === undefined) {
      this.#processTimer = setTimeout(() => {
        this.#processTimer = undefined;
        void this.#enqueue(() => this.#replaceCards());
      }, UPDATE_INTERVAL_MS);
      this.#processTimer.unref?.();
    }
  }

  async setStopTurnId(turnId: string): Promise<void> {
    if (this.#finished) return;
    const normalized = turnId.trim();
    if (!/^[A-Za-z0-9_-]+$/u.test(normalized)) throw new Error("stop turn ID is invalid");
    this.#stopTurnId = normalized;
  }

  async finish(options: ReplyFinishOptions = {}): Promise<void> {
    this.#terminalMentionOpenId = options.mentionOpenId;
    await this.#finish("completed");
  }

  async terminate(state: "failed" | "interrupted", body: string, options: { title?: string } = {}): Promise<void> {
    this.#terminalTitle = options.title;
    this.#redactionMode = "secrets-only";
    await this.append(body);
    await this.#finish(state, options.title === undefined ? undefined : { step: options.title });
  }

  async fail(): Promise<void> {
    await this.#finish("failed");
  }

  async #finish(
    state: TerminalReplyState,
    footer?: Partial<ReplyCardFooter>,
  ): Promise<void> {
    if (this.#terminalPromise !== undefined) return this.#terminalPromise;
    this.#finished = true;
    const started = this.start();
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#processTimer !== undefined) {
      clearTimeout(this.#processTimer);
      this.#processTimer = undefined;
    }
    this.#terminalPromise = this.#enqueue(async () => {
      await started;
      this.#state = state;
      this.#footer = { ...this.#footer, ...footer, step: footer?.step };
      if (this.#fallback) {
        await this.#sendPostFallback();
        return;
      }
      try {
        await this.#replaceCards();
        // The terminal full-card update already carries streaming_mode=false
        // and the final summary. A second card.settings request duplicated the
        // same state and delayed every final reply by another network round trip.
      } catch (error) {
        if (fallbackReason(error) === null) throw error;
        this.#fallback = true;
        await this.#sendPostFallback();
      }
    });
    return this.#terminalPromise;
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  #nextSequence(cardId: string): number {
    const sequence = this.#claimSequence?.(cardId) ?? this.#sequence + 1;
    if (!Number.isInteger(sequence) || sequence < 1 || sequence > 2_147_483_647) {
      throw new Error("Feishu reply-card sequence must be a positive int32");
    }
    this.#sequence = Math.max(this.#sequence, sequence);
    return sequence;
  }

  #safeBody(value: string): string {
    const redacted = this.#redactionMode === "secrets-only"
      ? redactSecretsForFeishu(value)
      : redactForFeishu(value);
    return sanitizeReplyMarkdown(redacted);
  }

  #process(): { content: string; expanded: boolean } | undefined {
    if (this.#processDisplayMode === "off") return undefined;
    const summaryLimit = this.#processDisplayMode === "compact" ? 1_500 : 8_000;
    const stageLimit = this.#processDisplayMode === "compact" ? 4 : 20;
    const summary = this.#safeBody(Array.from(this.#processSummary.trim()).slice(-summaryLimit).join(""));
    const stages = this.#processStages.slice(-stageLimit).map((stage) => this.#safeBody(stage));
    const sections = [
      summary.length === 0 ? "" : `**思考摘要**\n${summary}`,
      stages.length === 0 ? "" : `**执行轨迹**\n${stages.map((stage) => `- ${stage}`).join("\n")}`,
    ].filter((section) => section.length > 0);
    return sections.length === 0 ? undefined : { content: sections.join("\n\n"), expanded: !terminal(this.#state) };
  }

  async #send(request: ReplyTransportRequest): Promise<ReplyTransportResponse> {
    const bytes = envelopeBytes(request.envelope);
    if (bytes > REPLY_TRANSPORT_BUDGET_BYTES) throw new ReplyTransportBudgetError(bytes);
    if (
      this.#enqueueCardMutation === undefined &&
      (
        request.operation === "card.update" ||
        request.operation === "cardElement.content" ||
        request.operation === "card.settings"
      )
    ) {
      const now = Date.now();
      const delay = this.#lastMutationAt === undefined ? 0 : Math.max(0, this.#lastMutationAt + UPDATE_INTERVAL_MS - now);
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      this.#lastMutationAt = Date.now();
    }
    return this.#transport.request(request);
  }

  async #mutateCard(
    cardId: string,
    request: (sequence: number) => ReplyTransportRequest,
  ): Promise<void> {
    const operation = async (): Promise<void> => {
      const sequence = this.#nextSequence(cardId);
      await this.#send(request(sequence));
    };
    if (this.#enqueueCardMutation === undefined) {
      await operation();
      return;
    }
    await this.#enqueueCardMutation(cardId, operation);
  }

  #cardChunks(body: string): string[] {
    return splitToFit(body, (chunk, index, total) => {
      if (total < this.#cards.length) return false;
      const cardId = this.#cards[index]?.cardId ?? "card-id-conservative-placeholder".padEnd(256, "x");
      const card = renderReplyCard({
        redactionMode: this.#redactionMode,
        state: this.#state,
        body: chunk,
        footer: this.#footer,
        title: this.#terminalTitle ?? titleForChunk(index, total),
        streamingMode: !terminal(this.#state),
        mentionOpenId: index === 0 ? this.#terminalMentionOpenId : undefined,
        stopTurnId: index === 0 ? this.#stopTurnId : undefined,
        process: index === 0 ? this.#process() : undefined,
      });
      const createFits = envelopeBytes(createEnvelope(card)) <= REPLY_TRANSPORT_BUDGET_BYTES;
      const updateFits =
        envelopeBytes(updateEnvelope(cardId, card, Number.MAX_SAFE_INTEGER)) <=
        REPLY_TRANSPORT_BUDGET_BYTES;
      const contentFits =
        envelopeBytes(contentEnvelope(cardId, chunk, Number.MAX_SAFE_INTEGER)) <=
        REPLY_TRANSPORT_BUDGET_BYTES;
      return createFits && updateFits && contentFits;
    });
  }

  async #flushBody(): Promise<void> {
    if (!this.#dirty || this.#fallback) return;
    const chunks = this.#cardChunks(this.#safeBody(this.#rawBody));
    const countChanged = chunks.length !== this.#chunks.length;
    this.#chunks = chunks;
    this.#dirty = false;
    try {
      if (countChanged || chunks.length > this.#cards.length) {
        for (let index = 0; index < Math.min(this.#cards.length, chunks.length); index += 1) {
          const card = renderReplyCard({
            redactionMode: this.#redactionMode,
            state: this.#state,
            body: chunks[index]!,
            footer: this.#footer,
            title: this.#terminalTitle ?? titleForChunk(index, chunks.length),
            streamingMode: !terminal(this.#state),
            mentionOpenId: index === 0 ? this.#terminalMentionOpenId : undefined,
            stopTurnId: index === 0 ? this.#stopTurnId : undefined,
            process: index === 0 ? this.#process() : undefined,
          });
          const cardId = this.#cards[index]!.cardId;
          await this.#mutateCard(cardId, (sequence) => ({
            operation: "card.update",
            envelope: updateEnvelope(cardId, card, sequence),
          }));
        }
        for (let index = this.#cards.length; index < chunks.length; index += 1) {
          const card = renderReplyCard({
            redactionMode: this.#redactionMode,
            state: this.#state,
            body: chunks[index]!,
            footer: this.#footer,
            title: this.#terminalTitle ?? titleForChunk(index, chunks.length),
            streamingMode: !terminal(this.#state),
            mentionOpenId: index === 0 ? this.#terminalMentionOpenId : undefined,
            stopTurnId: index === 0 ? this.#stopTurnId : undefined,
            process: index === 0 ? this.#process() : undefined,
          });
          await this.#createAndReply(card);
        }
        return;
      }

      for (let index = 0; index < chunks.length; index += 1) {
        const cardId = this.#cards[index]!.cardId;
        await this.#mutateCard(cardId, (sequence) => ({
          operation: "cardElement.content",
          envelope: contentEnvelope(cardId, chunks[index]!, sequence),
        }));
      }
    } catch (error) {
      if (fallbackReason(error) === null) throw error;
      this.#fallback = true;
    }
  }

  async #replaceCards(): Promise<void> {
    const safeBody = this.#safeBody(this.#rawBody);
    this.#chunks = this.#cardChunks(safeBody);
    for (let index = 0; index < this.#cards.length; index += 1) {
      const card = renderReplyCard({
        redactionMode: this.#redactionMode,
        state: this.#state,
        body: this.#chunks[index] ?? "",
        footer: this.#footer,
        title: this.#terminalTitle ?? (this.#chunks.length > 1 ? titleForChunk(index, this.#chunks.length) : undefined),
        streamingMode: !terminal(this.#state),
        mentionOpenId: index === 0 ? this.#terminalMentionOpenId : undefined,
        stopTurnId: index === 0 ? this.#stopTurnId : undefined,
        process: index === 0 ? this.#process() : undefined,
      });
      const cardId = this.#cards[index]!.cardId;
      await this.#mutateCard(cardId, (sequence) => ({
        operation: "card.update",
        envelope: updateEnvelope(cardId, card, sequence),
      }));
    }
    for (let index = this.#cards.length; index < this.#chunks.length; index += 1) {
      const card = renderReplyCard({
        redactionMode: this.#redactionMode,
        state: this.#state,
        body: this.#chunks[index]!,
        footer: this.#footer,
        title: this.#terminalTitle ?? titleForChunk(index, this.#chunks.length),
        streamingMode: !terminal(this.#state),
        mentionOpenId: index === 0 ? this.#terminalMentionOpenId : undefined,
        stopTurnId: index === 0 ? this.#stopTurnId : undefined,
        process: index === 0 ? this.#process() : undefined,
      });
      await this.#createAndReply(card);
    }
  }

  async #createAndReply(card: ReplyCard): Promise<void> {
    const chunkIndex = this.#cards.length;
    let cardId = this.#reservedCards.get(chunkIndex);
    if (cardId === undefined) {
      const created = await this.#send({ operation: "card.create", envelope: createEnvelope(card) });
      if (created.cardId === undefined || created.cardId.length === 0) throw new Error("card.create returned no card ID");
      cardId = created.cardId;
      await this.#onCardReserved?.({ chunkIndex, cardId });
    }
    const replyUuid = this.#replyUuidFor("visible-card", chunkIndex);
    const replied = await this.#send(this.#sourceMessageId === null
      ? { operation: "message.create", envelope: interactiveCreateEnvelope(this.#chatId!, cardId, replyUuid) }
      : { operation: "message.reply", envelope: interactiveReplyEnvelope(this.#sourceMessageId, cardId, replyUuid) });
    if (replied.messageId === undefined || replied.messageId.length === 0) throw new Error("message delivery returned no message ID");
    this.#reservedCards.delete(chunkIndex);
    this.#cards.push({ cardId, messageId: replied.messageId });
    await this.#onCardVisible?.({ chunkIndex, cardId, messageId: replied.messageId });
  }

  async #sendPostFallback(): Promise<void> {
    if (this.#fallbackPosted) return;
    this.#fallbackPosted = true;
    const body = this.#safeBody(this.#rawBody) || (this.#state === "failed" ? "执行失败，请查看本机 Codex。" : "Codex 回复为空。");
    const safeBody = this.#terminalMentionOpenId === undefined
      ? body
      : `<at id="${this.#terminalMentionOpenId}"></at>\n${body}`;
    const chunks = splitToFit(safeBody, (chunk, index, total) => {
      const title = this.#terminalTitle ?? titleForChunk(index, total);
      const replyUuid = this.#replyUuidFor("fallback-post", index);
      const envelope = this.#sourceMessageId === null
        ? postCreateEnvelope(this.#chatId!, title, chunk, replyUuid)
        : postReplyEnvelope(this.#sourceMessageId, title, chunk, replyUuid);
      return envelopeBytes(envelope) <= REPLY_TRANSPORT_BUDGET_BYTES;
    });
    for (let index = 0; index < chunks.length; index += 1) {
      const title = this.#terminalTitle ?? titleForChunk(index, chunks.length);
      const replyUuid = this.#replyUuidFor("fallback-post", index);
      await this.#send(this.#sourceMessageId === null
        ? { operation: "message.create", envelope: postCreateEnvelope(this.#chatId!, title, chunks[index]!, replyUuid) }
        : { operation: "message.reply", envelope: postReplyEnvelope(this.#sourceMessageId, title, chunks[index]!, replyUuid) });
    }
  }

  #replyUuidFor(namespace: "visible-card" | "fallback-post", chunkIndex: number): string | undefined {
    return this.#replyUuid === undefined
      ? undefined
      : createHash("sha256").update(`${this.#replyUuid}:${namespace}:${chunkIndex}`).digest("hex").slice(0, 50);
  }
}
