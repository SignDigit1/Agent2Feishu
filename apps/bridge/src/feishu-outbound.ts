import { createHash } from "node:crypto";

import {
  ReplyStream,
  createOfficialReplyTransport,
} from "@codex-feishu/feishu/cards/stream-controller";
import type { Client } from "@larksuiteoapi/node-sdk";

import type { DesktopOutboundSender } from "./orchestrator.js";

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

/** SDK-backed outbound boundary. Every visible request/reply gets a stable Feishu UUID. */
export function createOfficialDesktopOutboundSender(client: Pick<Client, "im" | "cardkit">): DesktopOutboundSender {
  const transport = createOfficialReplyTransport(client);
  return {
    async sendDesktopRequest(input) {
      const response = await client.im.v1.message.create({
        data: {
          receive_id: input.chatId,
          msg_type: "text",
          content: JSON.stringify({ text: input.text }),
          uuid: uuid(input.idempotencyKey),
        },
        params: { receive_id_type: "chat_id" },
      });
      return { messageId: messageId(response) };
    },
    async createReplyStream(input) {
      return new ReplyStream({
        transport,
        sourceMessageId: input.sourceMessageId,
        replyUuid: uuid(input.idempotencyKey),
      });
    },
  };
}
