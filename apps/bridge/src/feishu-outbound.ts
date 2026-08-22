import { createHash } from "node:crypto";

import {
  ReplyStream,
  createOfficialReplyTransport,
  createRetryingReplyTransport,
} from "@codex-feishu/feishu/cards/stream-controller";
import type { ApprovalCard } from "@codex-feishu/feishu/cards/approval-card";
import type { SyncStore } from "@codex-feishu/core/store";
import type { Client } from "@larksuiteoapi/node-sdk";

import type { DesktopOutboundSender } from "./orchestrator.js";

// Feishu does not expose a caller-defined UUID on receive events. This
// invisible marker identifies owner-authored desktop mirrors even when the
// receive event arrives before the send API returns its message ID.
const DESKTOP_MIRROR_MARKER = "\u2063\u200b\u2063\u200c\u2063\u200d\u2063";

export function markDesktopMirrorText(text: string): string {
  return text.includes(DESKTOP_MIRROR_MARKER) ? text : `${text}${DESKTOP_MIRROR_MARKER}`;
}

export function isDesktopMirrorText(text: string): boolean {
  return text.includes(DESKTOP_MIRROR_MARKER);
}

export interface DesktopNotificationPolicy {
  ownerOpenId: string;
  shouldMentionOwner(): Promise<boolean>;
  ensureChatMuted?(chatId: string): Promise<void>;
  sendDesktopRequestAsUser?(input: { chatId: string; text: string; uuid: string }): Promise<{ messageId: string }>;
  onMuteError?(): void;
}

export interface DesktopReplyLifecycle {
  ensureTaskSettings(chatId: string): Promise<unknown>;
  onReplyFinished?(input: { chatId: string; turnId: string; state: "completed" | "failed" | "interrupted" }): Promise<void>;
}

async function ensureChatMuted(policy: DesktopNotificationPolicy | undefined, chatId: string): Promise<void> {
  try {
    await policy?.ensureChatMuted?.(chatId);
  } catch {
    try {
      policy?.onMuteError?.();
    } catch {
      // Muting and diagnostics are best-effort; neither may block delivery.
    }
  }
}

function uuid(idempotencyKey: string): string {
  return createHash("sha256").update(`desktop-outbound:${idempotencyKey}`).digest("hex").slice(0, 50);
}

function messageId(response: unknown): string {
  const value = response as { code?: unknown; msg?: unknown; data?: { message_id?: unknown } };
  if (typeof value?.code === "number" && value.code !== 0) {
    throw new Error(`im.v1.message.create failed (${value.code}): ${typeof value.msg === "string" ? value.msg : "unknown error"}`);
  }
  if (typeof value?.data?.message_id !== "string" || value.data.message_id.length === 0) {
    throw new Error("im.v1.message.create returned no message ID");
  }
  return value.data.message_id;
}

function cardId(response: unknown): string {
  const value = response as { code?: unknown; msg?: unknown; data?: { card_id?: unknown } };
  if (typeof value?.code === "number" && value.code !== 0) {
    throw new Error(`cardkit.v1.card.create failed (${value.code}): ${typeof value.msg === "string" ? value.msg : "unknown error"}`);
  }
  if (typeof value?.data?.card_id !== "string" || value.data.card_id.length === 0) throw new Error("cardkit.v1.card.create returned no card ID");
  return value.data.card_id;
}

/** Sends a standalone Card JSON 2.0 approval card into a mapped chat. */
export function createOfficialApprovalCardMessageSender(client: Pick<Client, "im" | "cardkit">): (input: { chatId: string; card: ApprovalCard; idempotencyKey: string }) => Promise<{ messageId: string; cardId: string }> {
  return async (input) => {
    const created = await client.cardkit.v1.card.create({ data: { type: "card_json", data: JSON.stringify(input.card) } });
    const id = cardId(created);
    const response = await client.im.v1.message.create({
      data: {
        receive_id: input.chatId,
        msg_type: "interactive",
        content: JSON.stringify({ type: "card", data: { card_id: id } }),
        uuid: uuid(`approval:${input.idempotencyKey}`),
      },
      params: { receive_id_type: "chat_id" },
    });
    return { messageId: messageId(response), cardId: id };
  };
}

/** Sends a standalone card when the caller does not need its remote message ID. */
export function createOfficialApprovalCardSender(client: Pick<Client, "im" | "cardkit">): (input: { chatId: string; card: ApprovalCard; idempotencyKey: string }) => Promise<void> {
  const send = createOfficialApprovalCardMessageSender(client);
  return async (input) => { await send(input); };
}

/** Checks a persisted message reference without treating transport errors as absence. */
export function createOfficialMessageExistenceChecker(client: Pick<Client, "im">): (messageId: string) => Promise<boolean> {
  return async (persistedMessageId) => {
    const response = await client.im.v1.message.get({ path: { message_id: persistedMessageId } });
    const value = response as { code?: unknown; msg?: unknown; data?: { items?: Array<{ message_id?: unknown; deleted?: unknown }> } };
    if (typeof value.code === "number" && value.code !== 0) {
      throw new Error(`im.v1.message.get failed (${value.code}): ${typeof value.msg === "string" ? value.msg : "unknown error"}`);
    }
    if (!Array.isArray(value.data?.items)) throw new Error("im.v1.message.get returned a malformed response");
    return value.data.items.some((item) => item.message_id === persistedMessageId && item.deleted !== true);
  };
}

/** Pins the task settings message as the chat's top notice. */
export function createOfficialTaskSettingsPinner(client: Pick<Client, "im">): (input: { chatId: string; messageId: string }) => Promise<void> {
  return async (input) => {
    const response = await client.im.v1.chatTopNotice.putTopNotice({
      path: { chat_id: input.chatId },
      data: { chat_top_notice: [{ action_type: "1", message_id: input.messageId }] },
    });
    const value = response as { code?: unknown; msg?: unknown };
    if (typeof value.code === "number" && value.code !== 0) {
      throw new Error(`im.v1.chatTopNotice.putTopNotice failed (${value.code}): ${typeof value.msg === "string" ? value.msg : "unknown error"}`);
    }
  };
}

/** Updates the CardKit entity referenced by an approval message. */
export function createOfficialApprovalCardUpdater(client: Pick<Client, "cardkit">): (input: { messageId: string; cardId: string; card: ApprovalCard }) => Promise<void> {
  let sequence = Math.floor(Date.now() / 1_000);
  return async (input) => {
    sequence = Math.max(sequence + 1, Math.floor(Date.now() / 1_000) + 1);
    const response = await client.cardkit.v1.card.update({
      path: { card_id: input.cardId },
      data: {
        card: { type: "card_json", data: JSON.stringify(input.card) },
        sequence,
        uuid: createHash("sha256").update(`approval-card-update:${input.cardId}:${sequence}`).digest("hex").slice(0, 50),
      },
    });
    const value = response as { code?: unknown; msg?: unknown };
    if (typeof value.code === "number" && value.code !== 0) {
      throw new Error(`cardkit.v1.card.update failed (${value.code}): ${typeof value.msg === "string" ? value.msg : "unknown error"}`);
    }
  };
}

/** Replaces a directly embedded interactive message card. */
export function createOfficialInteractiveMessageUpdater(client: Pick<Client, "im">): (input: { messageId: string; card: ApprovalCard }) => Promise<void> {
  return async (input) => {
    const response = await client.im.v1.message.patch({
      path: { message_id: input.messageId },
      data: { content: JSON.stringify(input.card) },
    });
    const value = response as { code?: unknown; msg?: unknown };
    if (typeof value.code === "number" && value.code !== 0) {
      throw new Error(`im.v1.message.patch failed (${value.code}): ${typeof value.msg === "string" ? value.msg : "unknown error"}`);
    }
  };
}

/** SDK-backed outbound boundary. Every visible request/reply gets a stable Feishu UUID. */
export function createOfficialDesktopOutboundSender(
  client: Pick<Client, "im" | "cardkit">,
  store?: Pick<SyncStore, "claimReplyCardSequence" | "findOutboundIntent" | "findReplyCardDeliveries" | "findReservedReplyCards" | "markApprovalTurnCompleted" | "markReplyCardStreamState" | "recordDesktopMirrorMessage" | "recordOutboundIntent" | "reserveReplyCardDelivery" | "saveReplyCardDelivery" | "setOutboundIntentResult">,
  notificationPolicy?: DesktopNotificationPolicy,
  lifecycle?: DesktopReplyLifecycle,
): DesktopOutboundSender {
  const baseTransport = createOfficialReplyTransport(client);
  const streams = new Map<string, ReplyStream>();
  const recordReplyFinished = async (input: { chatId: string; turnId: string; state: "completed" | "failed" | "interrupted" }): Promise<void> => {
    try {
      store?.markReplyCardStreamState(input.turnId, input.state);
    } catch {
      // The remote reply is already terminal; local recovery bookkeeping may
      // retry later but must never make the visible delivery fail.
    }
    try {
      store?.markApprovalTurnCompleted(input.chatId, input.turnId);
    } catch {
      // Approval-card status is supplementary to the completed reply.
    }
    try {
      await lifecycle?.onReplyFinished?.(input);
    } catch {
      // A stale approval status must not replay an already-visible reply.
    }
  };
  return {
    async sendDesktopRequest(input) {
      await ensureChatMuted(notificationPolicy, input.chatId);
      const requestUuid = uuid(input.idempotencyKey);
      if (notificationPolicy?.sendDesktopRequestAsUser !== undefined) {
        const sent = await notificationPolicy.sendDesktopRequestAsUser({
          chatId: input.chatId,
          text: input.text,
          uuid: requestUuid,
        });
        store?.recordDesktopMirrorMessage(sent.messageId);
        return sent;
      }
      const response = await client.im.v1.message.create({
        data: {
          receive_id: input.chatId,
          msg_type: "text",
          content: JSON.stringify({ text: input.text }),
          uuid: requestUuid,
        },
        params: { receive_id_type: "chat_id" },
      });
      return { messageId: messageId(response) };
    },
    async createReplyStream(input) {
      await lifecycle?.ensureTaskSettings(input.chatId);
      const transport = createRetryingReplyTransport({
        request: async (request) => {
          await ensureChatMuted(notificationPolicy, input.chatId);
          return baseTransport.request(request);
        },
      });
      const stream = new ReplyStream({
        transport,
        chatId: input.chatId,
        sourceMessageId: input.sourceMessageId,
        replyUuid: uuid(input.idempotencyKey),
        existingCards: store?.findReplyCardDeliveries(input.turnId).map(({ cardId, messageId }) => ({ cardId, messageId })),
        reservedCards: store?.findReservedReplyCards(input.turnId).map(({ chunkIndex, cardId }) => ({ chunkIndex, cardId })),
        onCardReserved: store === undefined ? undefined : (card) => {
          store.reserveReplyCardDelivery({ turnId: input.turnId, ...card });
        },
        onCardVisible: store === undefined ? undefined : (card) => {
          store.saveReplyCardDelivery({ turnId: input.turnId, ...card });
        },
        claimSequence: store === undefined ? undefined : (cardId) => store.claimReplyCardSequence(input.turnId, cardId),
      });
      streams.set(input.turnId, stream);
      const stage = store?.findOutboundIntent(`desktop-stage:${input.turnId}`)?.result as { label?: unknown } | null;
      if (typeof stage?.label === "string") await stream.setStatus("processing", { step: stage.label });
      return {
        append: (text) => stream.append(text),
        setStopTurnId: (turnId) => stream.setStopTurnId(turnId),
        terminate: async (state, body) => {
          await stream.terminate(state, body);
          await recordReplyFinished({ chatId: input.chatId, turnId: input.turnId, state });
        },
        finish: async () => {
          let mentionOpenId: string | undefined;
          try {
            if (notificationPolicy !== undefined && await notificationPolicy.shouldMentionOwner()) {
              mentionOpenId = notificationPolicy.ownerOpenId;
            }
          } catch {
            // A lock-state or preference failure must never block reply delivery.
          }
          await stream.finish();
          await recordReplyFinished({ chatId: input.chatId, turnId: input.turnId, state: "completed" });
          if (mentionOpenId !== undefined) {
            await ensureChatMuted(notificationPolicy, input.chatId);
            const response = await client.im.v1.message.create({
              data: {
                receive_id: input.chatId,
                msg_type: "text",
                content: JSON.stringify({ text: `<at user_id="${mentionOpenId}">你</at>` }),
                uuid: uuid(`${input.idempotencyKey}:terminal-notification`),
              },
              params: { receive_id_type: "chat_id" },
            });
            messageId(response);
          }
        },
      };
    },
    async updateStage(input) {
      store?.recordOutboundIntent({ idempotencyKey: `desktop-stage:${input.turnId}`, kind: "desktop-stage", payload: { label: input.label } });
      store?.setOutboundIntentResult(`desktop-stage:${input.turnId}`, { label: input.label });
      await streams.get(input.turnId)?.setStatus("processing", { step: input.label });
    },
  };
}
