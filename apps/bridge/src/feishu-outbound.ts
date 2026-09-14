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
import { isUserAuthorizationRequiredError } from "./feishu-user-auth.js";

// Feishu does not expose a caller-defined UUID on receive events. This
// invisible marker identifies owner-authored desktop mirrors even when the
// receive event arrives before the send API returns its message ID.
const DESKTOP_MIRROR_MARKER = "\u2063\u200b\u2063\u200c\u2063\u200d\u2063";
const USER_AUTHORIZATION_REMINDER = "飞书用户身份授权已失效，电脑端输入暂未同步。请在 Mac 菜单栏的「Codex Feishu Sync」中选择「重新授权飞书用户身份…」。授权完成后会自动恢复。";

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

function hasKnownTaskSettingsCard(
  store: Pick<SyncStore, "findOutboundIntent"> | undefined,
  chatId: string,
): boolean {
  if (typeof store?.findOutboundIntent !== "function") return false;
  const key = `task-settings-card:${createHash("sha256").update(chatId).digest("hex")}`;
  const result = store?.findOutboundIntent(key)?.result;
  return typeof result === "object" && result !== null &&
    "messageId" in result && typeof result.messageId === "string" && result.messageId.length > 0;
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
export function createOfficialApprovalCardMessageSender(
  client: Pick<Client, "im" | "cardkit">,
): (input: { chatId: string; card: ApprovalCard; idempotencyKey: string; mentionOpenId?: string }) => Promise<{ messageId: string; cardId: string }> {
  return async (input) => {
    let card = input.card;
    if (input.mentionOpenId !== undefined) {
      if (!/^[A-Za-z0-9_-]+$/u.test(input.mentionOpenId)) throw new Error("approval owner Open ID is invalid");
      card = {
        ...input.card,
        body: {
          elements: [
            { tag: "markdown", content: `<at id="${input.mentionOpenId}"></at> 有操作等待批准` },
            ...input.card.body.elements,
          ],
        },
      };
    }
    const created = await client.cardkit.v1.card.create({ data: { type: "card_json", data: JSON.stringify(card) } });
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
export function createOfficialApprovalCardSender(client: Pick<Client, "im" | "cardkit">): (input: { chatId: string; card: ApprovalCard; idempotencyKey: string; mentionOpenId?: string }) => Promise<void> {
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

/** Replaces the card through the one-time token attached to its action event. */
export function createOfficialApprovalActionTokenUpdater(
  client: Pick<Client, "request">,
): (input: { token: string; card: ApprovalCard }) => Promise<void> {
  return async (input) => {
    const response = await client.request({
      method: "POST",
      url: "open-apis/interactive/v1/card/update",
      data: { token: input.token, card: input.card },
    });
    const value = response as { code?: unknown; msg?: unknown };
    if (typeof value?.code === "number" && value.code !== 0) {
      throw new Error(`interactive.v1.card.update failed (${value.code}): ${typeof value.msg === "string" ? value.msg : "unknown error"}`);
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
  store?: Pick<SyncStore, "claimReplyCardSequence" | "findOutboundIntent" | "findReplyCardDeliveries" | "findReservedReplyCards" | "findThreadModelPreference" | "markReplyCardStreamState" | "recordDesktopMirrorMessage" | "recordOutboundIntent" | "reserveReplyCardDelivery" | "saveReplyCardDelivery" | "setOutboundIntentResult">,
  notificationPolicy?: DesktopNotificationPolicy,
  lifecycle?: DesktopReplyLifecycle,
): DesktopOutboundSender {
  const baseTransport = createOfficialReplyTransport(client);
  const streams = new Map<string, ReplyStream>();
  const pendingProcess = new Map<string, { summary: string; stages: string[] }>();
  let authorizationReminderSent = false;
  const recordReplyFinished = async (input: { chatId: string; turnId: string; state: "completed" | "failed" | "interrupted" }): Promise<void> => {
    pendingProcess.delete(input.turnId);
    try {
      store?.markReplyCardStreamState(input.turnId, input.state);
    } catch {
      // The remote reply is already terminal; local recovery bookkeeping may
      // retry later but must never make the visible delivery fail.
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
        try {
          const sent = await notificationPolicy.sendDesktopRequestAsUser({
            chatId: input.chatId,
            text: input.text,
            uuid: requestUuid,
          });
          authorizationReminderSent = false;
          store?.recordDesktopMirrorMessage(sent.messageId);
          return sent;
        } catch (error) {
          if (isUserAuthorizationRequiredError(error) && !authorizationReminderSent) {
            try {
              const response = await client.im.v1.message.create({
                data: {
                  receive_id: input.chatId,
                  msg_type: "text",
                  content: JSON.stringify({ text: USER_AUTHORIZATION_REMINDER }),
                  uuid: uuid(`user-authorization-reminder:${input.idempotencyKey}`),
                },
                params: { receive_id_type: "chat_id" },
              });
              messageId(response);
              authorizationReminderSent = true;
            } catch {
              // The original user-auth failure remains retryable even if the
              // supplementary bot reminder cannot be delivered.
            }
          }
          throw error;
        }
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
      const settings = lifecycle?.ensureTaskSettings(input.chatId);
      if (settings !== undefined) {
        if (hasKnownTaskSettingsCard(store, input.chatId)) {
          // Existing cards are verified/refreshed in the background. Blocking
          // every reply on message.get + card.patch adds two remote round trips.
          void settings.catch(() => undefined);
        } else {
          // A new group must still receive and pin its settings card before
          // the first Codex reply, preserving the user-visible ordering.
          await settings;
        }
      }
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
        processDisplayMode: input.threadId === undefined ? "compact" : store?.findThreadModelPreference(input.threadId)?.processDisplayMode ?? "compact",
      });
      streams.set(input.turnId, stream);
      const process = pendingProcess.get(input.turnId);
      if (process !== undefined) {
        await stream.updateProcess({ summary: process.summary });
        for (const stageLabel of process.stages) await stream.updateProcess({ stage: stageLabel });
      }
      const stage = store?.findOutboundIntent(`desktop-stage:${input.turnId}`)?.result as { label?: unknown } | null;
      if (typeof stage?.label === "string") {
        await stream.setStatus("processing", { step: stage.label });
        await stream.updateProcess({ stage: stage.label });
      }
      const notifyOwner = async (): Promise<void> => {
        let mentionOpenId: string | undefined;
        try {
          if (notificationPolicy !== undefined && await notificationPolicy.shouldMentionOwner()) {
            mentionOpenId = notificationPolicy.ownerOpenId;
          }
        } catch {
          // A lock-state or preference failure must never block reply delivery.
        }
        if (mentionOpenId === undefined) return;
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
      };
      return {
        append: (text) => stream.append(text),
        updateProcess: (update) => stream.updateProcess(update),
        setStopTurnId: (turnId) => stream.setStopTurnId(turnId),
        terminate: async (state, body, options) => {
          await stream.terminate(state, body, options);
          await recordReplyFinished({ chatId: input.chatId, turnId: input.turnId, state });
          if (options?.notify) await notifyOwner();
        },
        finish: async () => {
          await stream.finish();
          await recordReplyFinished({ chatId: input.chatId, turnId: input.turnId, state: "completed" });
          await notifyOwner();
        },
      };
    },
    async updateStage(input) {
      store?.recordOutboundIntent({ idempotencyKey: `desktop-stage:${input.turnId}`, kind: "desktop-stage", payload: { label: input.label } });
      store?.setOutboundIntentResult(`desktop-stage:${input.turnId}`, { label: input.label });
      await streams.get(input.turnId)?.updateProcess({ stage: input.label });
      await streams.get(input.turnId)?.setStatus("processing", { step: input.label });
    },
    async updateProcess(input) {
      if (!pendingProcess.has(input.turnId) && pendingProcess.size >= 100) {
        const oldest = pendingProcess.keys().next().value as string | undefined;
        if (oldest !== undefined) pendingProcess.delete(oldest);
      }
      const pending = pendingProcess.get(input.turnId) ?? { summary: "", stages: [] };
      if (typeof input.summary === "string") pending.summary = input.summary;
      if (typeof input.summaryDelta === "string") pending.summary += input.summaryDelta;
      if (typeof input.stage === "string" && pending.stages.at(-1) !== input.stage) pending.stages.push(input.stage);
      pendingProcess.set(input.turnId, pending);
      await streams.get(input.turnId)?.updateProcess({ summary: input.summary, summaryDelta: input.summaryDelta, stage: input.stage });
    },
  };
}
