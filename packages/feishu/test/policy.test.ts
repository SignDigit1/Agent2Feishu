import { describe, expect, it } from "vitest";

import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";

import { admitMessage } from "../src/policy.js";

const ownerMention: InboundFeishuMessage = {
  eventId: "evt-owner",
  messageId: "om-owner",
  chatId: "oc-mapped",
  senderOpenId: "ou-owner",
  text: "run tests",
  mentionedBot: true,
  createdAt: 1_800_000,
  attachments: [],
};

const context = {
  ownerOpenId: "ou-owner",
  botOpenId: "ou-bot",
  now: 2_000_000,
  maxAgeMs: 12 * 60 * 60 * 1_000,
  mappingLookup: {
    findActiveThreadByChatId(chatId: string) {
      return chatId === "oc-mapped"
        ? { threadId: "thr-mapped", chatId, projectKey: "p-mapped" }
        : null;
    },
  },
};

describe("admitMessage", () => {
  it("accepts an owner mention from an actively mapped chat", () => {
    // Break caught: rejecting the only group-message shape allowed to reach Codex.
    expect(admitMessage(ownerMention, context)).toEqual({ accepted: true });
  });

  it("accepts a plain owner message without a bot mention", () => {
    // Break caught: restoring the obsolete mention-only gate for mapped task chats.
    expect(admitMessage({ ...ownerMention, mentionedBot: false }, context)).toEqual({ accepted: true });
  });

  it("accepts only the bound owner", () => {
    // Break caught: allowing another group member to start a Codex turn.
    expect(admitMessage({ ...ownerMention, senderOpenId: "ou-other" }, context)).toEqual({
      accepted: false,
      reason: "not_owner",
    });
  });

  it("rejects the bot's own messages before owner policy", () => {
    // Break caught: recursively ingesting output sent by the configured bot.
    expect(admitMessage({ ...ownerMention, senderOpenId: "ou-bot" }, context)).toEqual({
      accepted: false,
      reason: "self_message",
    });
  });

  it("admits an owner message from an unmapped chat for manual task creation", () => {
    // Break caught: rejecting the first message before the bridge can offer project selection.
    expect(admitMessage({ ...ownerMention, chatId: "oc-unknown" }, context)).toEqual({ accepted: true });
  });

  it("rejects messages older than the 12-hour ingress window", () => {
    // Break caught: replaying an old message after reconnection or local downtime.
    expect(
      admitMessage({ ...ownerMention, createdAt: context.now - context.maxAgeMs - 1 }, context),
    ).toEqual({ accepted: false, reason: "stale_message" });
  });
});
