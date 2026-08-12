import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";

export interface ActiveChatMapping {
  threadId: string;
  chatId: string;
  projectKey: string;
}

export interface ActiveChatMappingLookup {
  findActiveThreadByChatId(chatId: string): ActiveChatMapping | null;
}

export type MessageRejectionReason =
  | "missing_mention"
  | "not_owner"
  | "self_message"
  | "unmapped_chat"
  | "stale_message";

export type MessageAdmission =
  | { accepted: true }
  | { accepted: false; reason: MessageRejectionReason };

export interface MessageAdmissionContext {
  ownerOpenId: string;
  botOpenId: string;
  mappingLookup: ActiveChatMappingLookup;
  now: number;
  maxAgeMs: number;
}

export function admitMessage(
  message: InboundFeishuMessage,
  context: MessageAdmissionContext,
): MessageAdmission {
  if (!message.mentionedBot) {
    return { accepted: false, reason: "missing_mention" };
  }
  if (message.senderOpenId === context.botOpenId) {
    return { accepted: false, reason: "self_message" };
  }
  if (message.senderOpenId !== context.ownerOpenId) {
    return { accepted: false, reason: "not_owner" };
  }
  if (context.mappingLookup.findActiveThreadByChatId(message.chatId) === null) {
    return { accepted: false, reason: "unmapped_chat" };
  }
  if (
    !Number.isFinite(message.createdAt) ||
    message.createdAt <= 0 ||
    context.now - message.createdAt > context.maxAgeMs
  ) {
    return { accepted: false, reason: "stale_message" };
  }
  return { accepted: true };
}
