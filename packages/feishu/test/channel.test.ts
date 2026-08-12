import { describe, expect, it, vi } from "vitest";

import {
  FeishuChannelAdapter,
  type FeishuChannelTransport,
  type FeishuChannelTransportEvent,
} from "../src/channel.js";

type Listener = (payload: unknown) => void | Promise<void>;

class RecordedTransport implements FeishuChannelTransport {
  readonly eventListeners = new Map<FeishuChannelTransportEvent, Listener>();
  readonly statusListeners = new Map<"reconnecting" | "reconnected" | "error", Listener>();
  started = false;

  register(event: FeishuChannelTransportEvent, listener: Listener): void {
    this.eventListeners.set(event, listener);
  }

  on(event: "reconnecting" | "reconnected" | "error", listener: Listener): void {
    this.statusListeners.set(event, listener);
  }

  async start(): Promise<void> {
    this.started = true;
  }

  async emit(event: FeishuChannelTransportEvent, payload: unknown): Promise<void> {
    await this.eventListeners.get(event)?.(payload);
  }
}

const recordedTextMention = {
  schema: "2.0",
  header: {
    event_id: "evt-text-1",
    event_type: "im.message.receive_v1",
    create_time: "1800000",
    tenant_key: "tenant-redacted",
    app_id: "cli-redacted",
  },
  event: {
    sender: {
      sender_id: { union_id: "on-redacted", user_id: "redacted", open_id: "ou-owner" },
      sender_type: "user",
      tenant_key: "tenant-redacted",
    },
    message: {
      message_id: "om-text-1",
      root_id: "",
      parent_id: "",
      create_time: "1800000",
      chat_id: "oc-mapped",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 run tests" }),
      mentions: [
        {
          key: "@_user_1",
          id: { union_id: "on-bot", user_id: "bot-redacted", open_id: "ou-bot" },
          name: "Codex",
          tenant_key: "tenant-redacted",
        },
      ],
    },
  },
};

const recordedImageMention = {
  ...recordedTextMention,
  header: { ...recordedTextMention.header, event_id: "evt-image-1" },
  event: {
    ...recordedTextMention.event,
    message: {
      ...recordedTextMention.event.message,
      message_id: "om-image-1",
      message_type: "image",
      content: JSON.stringify({ image_key: "img-redacted" }),
    },
  },
};

const recordedFileMention = {
  ...recordedTextMention,
  header: { ...recordedTextMention.header, event_id: "evt-file-1" },
  event: {
    ...recordedTextMention.event,
    message: {
      ...recordedTextMention.event.message,
      message_id: "om-file-1",
      message_type: "file",
      content: JSON.stringify({ file_key: "file-redacted", file_name: "notes.txt" }),
    },
  },
};

function createHarness(overrides: { now?: () => number } = {}) {
  const transport = new RecordedTransport();
  const messages: unknown[] = [];
  const cardActions: unknown[] = [];
  const botLeaves: unknown[] = [];
  const statuses: unknown[] = [];
  const adapter = new FeishuChannelAdapter({
    appId: "cli-redacted",
    appSecret: "secret-redacted",
    ownerOpenId: "ou-owner",
    botOpenId: "ou-bot",
    mappingLookup: {
      findActiveThreadByChatId(chatId: string) {
        return chatId === "oc-mapped"
          ? { threadId: "thr-mapped", chatId, projectKey: "p-mapped" }
          : null;
      },
    },
    transportFactory: () => transport,
    now: overrides.now ?? (() => 2_000_000),
    handlers: {
      message(message) {
        messages.push(message);
      },
      cardAction(action) {
        cardActions.push(action);
      },
      botLeave(event) {
        botLeaves.push(event);
      },
      connectionStatus(status) {
        statuses.push(status);
      },
    },
  });
  return { adapter, transport, messages, cardActions, botLeaves, statuses };
}

describe("FeishuChannelAdapter", () => {
  it("starts one long-connection transport with only the supported event surface", async () => {
    // Break caught: enabling a webhook/all-message path or silently subscribing to an unreviewed event.
    const { adapter, transport } = createHarness();

    await adapter.connect();

    expect(transport.started).toBe(true);
    expect([...transport.eventListeners.keys()]).toEqual(["message", "cardAction", "botLeave"]);
    expect([...transport.statusListeners.keys()]).toEqual(["reconnecting", "reconnected", "error"]);
  });

  it("normalizes a recorded redacted text mention before observable business admission", async () => {
    // Break caught: forwarding SDK payload shape or leaving the bot mention in the user's prompt.
    const { adapter, transport, messages } = createHarness();
    await adapter.connect();

    await transport.emit("message", recordedTextMention);

    expect(messages).toEqual([
      {
        eventId: "evt-text-1",
        messageId: "om-text-1",
        chatId: "oc-mapped",
        senderOpenId: "ou-owner",
        text: "run tests",
        mentionedBot: true,
        createdAt: 1_800_000,
        attachments: [],
      },
    ]);
  });

  it.each([
    [recordedImageMention, { fileKey: "img-redacted", name: "image", mimeType: "image/*", sizeBytes: null }],
    [recordedFileMention, { fileKey: "file-redacted", name: "notes.txt", mimeType: null, sizeBytes: null }],
  ])("normalizes a recorded redacted resource payload", async (payload, attachment) => {
    // Break caught: dropping an allowed image/file resource before the bounded downloader can inspect it.
    const { adapter, transport, messages } = createHarness();
    await adapter.connect();

    await transport.emit("message", payload);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ text: "", attachments: [attachment] });
  });

  it.each(["audio", "media", "sticker"])("marks %s unsupported before business dispatch", async (messageType) => {
    // Break caught: starting Codex for an audio, video/media, or sticker payload.
    const { adapter, transport, messages } = createHarness();
    await adapter.connect();

    await transport.emit("message", {
      ...recordedTextMention,
      header: { ...recordedTextMention.header, event_id: `evt-${messageType}` },
      event: {
        ...recordedTextMention.event,
        message: {
          ...recordedTextMention.event.message,
          message_id: `om-${messageType}`,
          message_type: messageType,
          content: JSON.stringify({ file_key: "unsupported-redacted" }),
        },
      },
    });

    expect(messages).toEqual([]);
  });

  it("keeps non-owner, unmentioned, self, unmapped, stale, and duplicate events out of the handler", async () => {
    // Break caught: applying ingress policy only after the business handler has started work.
    const { adapter, transport, messages } = createHarness();
    await adapter.connect();
    const variants = [
      { ...recordedTextMention, header: { ...recordedTextMention.header, event_id: "evt-accepted" } },
      {
        ...recordedTextMention,
        header: { ...recordedTextMention.header, event_id: "evt-non-owner" },
        event: {
          ...recordedTextMention.event,
          sender: {
            ...recordedTextMention.event.sender,
            sender_id: { ...recordedTextMention.event.sender.sender_id, open_id: "ou-other" },
          },
        },
      },
      {
        ...recordedTextMention,
        header: { ...recordedTextMention.header, event_id: "evt-unmentioned" },
        event: {
          ...recordedTextMention.event,
          message: { ...recordedTextMention.event.message, mentions: [] },
        },
      },
      {
        ...recordedTextMention,
        header: { ...recordedTextMention.header, event_id: "evt-self" },
        event: {
          ...recordedTextMention.event,
          sender: {
            ...recordedTextMention.event.sender,
            sender_id: { ...recordedTextMention.event.sender.sender_id, open_id: "ou-bot" },
          },
        },
      },
      {
        ...recordedTextMention,
        header: { ...recordedTextMention.header, event_id: "evt-unmapped" },
        event: {
          ...recordedTextMention.event,
          message: { ...recordedTextMention.event.message, chat_id: "oc-unmapped" },
        },
      },
      {
        ...recordedTextMention,
        header: { ...recordedTextMention.header, event_id: "evt-stale" },
        event: {
          ...recordedTextMention.event,
          message: { ...recordedTextMention.event.message, create_time: String(2_000_000 - 12 * 60 * 60 * 1_000 - 1) },
        },
      },
      { ...recordedTextMention, header: { ...recordedTextMention.header, event_id: "evt-accepted" } },
    ];

    for (const payload of variants) {
      await transport.emit("message", payload);
    }

    expect(messages).toHaveLength(1);
  });

  it("retains an event-ID dedup claim for exactly the 12-hour ingress window", async () => {
    // Break caught: accepting an event replay inside 12 hours or retaining an in-memory claim forever.
    let now = 2_000_000;
    const { adapter, transport, messages } = createHarness({ now: () => now });
    await adapter.connect();
    await transport.emit("message", recordedTextMention);

    now += 12 * 60 * 60 * 1_000 - 1;
    await transport.emit("message", {
      ...recordedTextMention,
      event: {
        ...recordedTextMention.event,
        message: {
          ...recordedTextMention.event.message,
          message_id: "om-replay-inside-window",
          create_time: String(now),
        },
      },
    });

    now += 2;
    await transport.emit("message", {
      ...recordedTextMention,
      event: {
        ...recordedTextMention.event,
        message: {
          ...recordedTextMention.event.message,
          message_id: "om-replay-after-window",
          create_time: String(now),
        },
      },
    });

    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      { eventId: "evt-text-1", messageId: "om-text-1" },
      { eventId: "evt-text-1", messageId: "om-replay-after-window" },
    ]);
  });

  it("serializes admitted handlers within each chat", async () => {
    // Break caught: racing two turns for one mapped group while the first handler is still active.
    const transport = new RecordedTransport();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const adapter = new FeishuChannelAdapter({
      appId: "cli-redacted",
      appSecret: "secret-redacted",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr", chatId: "oc-mapped", projectKey: "p" }) },
      transportFactory: () => transport,
      now: () => 2_000_000,
      handlers: {
        async message(message) {
          order.push(`start:${message.messageId}`);
          if (message.messageId === "om-first") await firstPending;
          order.push(`end:${message.messageId}`);
        },
      },
    });
    await adapter.connect();
    const first = transport.emit("message", {
      ...recordedTextMention,
      header: { ...recordedTextMention.header, event_id: "evt-first" },
      event: { ...recordedTextMention.event, message: { ...recordedTextMention.event.message, message_id: "om-first" } },
    });
    const second = transport.emit("message", {
      ...recordedTextMention,
      header: { ...recordedTextMention.header, event_id: "evt-second" },
      event: { ...recordedTextMention.event, message: { ...recordedTextMention.event.message, message_id: "om-second" } },
    });
    await vi.waitFor(() => expect(order).toEqual(["start:om-first"]));

    releaseFirst();
    await Promise.all([first, second]);

    expect(order).toEqual(["start:om-first", "end:om-first", "start:om-second", "end:om-second"]);
  });

  it("normalizes card, bot-leave, and connection status events", async () => {
    // Break caught: exposing raw SDK callback payloads or losing connection lifecycle signals.
    const { adapter, transport, cardActions, botLeaves, statuses } = createHarness();
    await adapter.connect();
    await transport.emit("cardAction", {
      schema: "2.0",
      header: { event_id: "evt-card", create_time: "1900000" },
      event: {
        operator: { open_id: "ou-owner" },
        context: { open_message_id: "om-card", open_chat_id: "oc-mapped" },
        action: { tag: "button", value: { action: "stop", turnId: "turn-redacted" } },
      },
    });
    await transport.emit("botLeave", {
      schema: "2.0",
      header: { event_id: "evt-leave", create_time: "1950000" },
      event: { chat_id: "oc-mapped", operator_id: { open_id: "ou-owner" } },
    });
    await transport.statusListeners.get("reconnecting")?.({ attempt: 2 });
    await transport.statusListeners.get("reconnected")?.({});
    const failure = new Error("socket redacted");
    await transport.statusListeners.get("error")?.(failure);

    expect(cardActions).toEqual([
      {
        eventId: "evt-card",
        chatId: "oc-mapped",
        messageId: "om-card",
        operatorOpenId: "ou-owner",
        action: { action: "stop", turnId: "turn-redacted" },
        createdAt: 1_900_000,
      },
    ]);
    expect(botLeaves).toEqual([
      { eventId: "evt-leave", chatId: "oc-mapped", operatorOpenId: "ou-owner", createdAt: 1_950_000 },
    ]);
    expect(statuses).toEqual([
      { type: "reconnecting", attempt: 2 },
      { type: "reconnected" },
      { type: "error", error: failure },
    ]);
  });
});
