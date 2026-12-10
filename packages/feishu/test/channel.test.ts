import { describe, expect, it, vi } from "vitest";

import {
  FeishuChannelAdapter,
  type FeishuChannelHandlers,
  type FeishuChannelTransport,
  type FeishuChannelTransportEvent,
} from "../src/channel.js";

type Listener = (payload: unknown) => void | Promise<void>;

class RecordedTransport implements FeishuChannelTransport {
  readonly eventListeners = new Map<FeishuChannelTransportEvent, Listener>();
  readonly statusListeners = new Map<"reconnecting" | "reconnected" | "error", Listener>();
  started = false;
  readonly stop = vi.fn(async () => undefined);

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

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createAdapterWithHandlers(
  transport: FeishuChannelTransport,
  handlers: FeishuChannelHandlers,
): FeishuChannelAdapter {
  return new FeishuChannelAdapter({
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
    now: () => 2_000_000,
    handlers,
  });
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

function recordedMessage(eventId: string, messageId: string, chatId = "oc-mapped") {
  return {
    ...recordedTextMention,
    header: { ...recordedTextMention.header, event_id: eventId },
    event: {
      ...recordedTextMention.event,
      message: { ...recordedTextMention.event.message, message_id: messageId, chat_id: chatId },
    },
  };
}

function createHarness(overrides: {
  now?: () => number;
  resolveQuotedMessage?: (messageId: string) => Promise<string | null>;
} = {}) {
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
    resolveQuotedMessage: overrides.resolveQuotedMessage,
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

  it("resolves a replied-to Feishu message and includes it in the Codex input", async () => {
    const resolveQuotedMessage = vi.fn(async () => "quoted answer\nsecond line");
    const { adapter, transport, messages } = createHarness({ resolveQuotedMessage });
    await adapter.connect();
    const payload = recordedMessage("evt-quote-1", "om-quote-1");
    payload.event.message.parent_id = "om-parent-1";

    await transport.emit("message", payload);

    expect(resolveQuotedMessage).toHaveBeenCalledWith("om-parent-1");
    expect(messages).toEqual([expect.objectContaining({
      text: "引用的飞书消息：\n> quoted answer\n> second line\n\n当前输入：\nrun tests",
    })]);
  });

  it("still delivers the current input when quoted-message lookup fails", async () => {
    const { adapter, transport, messages } = createHarness({
      resolveQuotedMessage: vi.fn(async () => { throw new Error("temporary lookup failure"); }),
    });
    await adapter.connect();
    const payload = recordedMessage("evt-quote-failed", "om-quote-failed");
    payload.event.message.parent_id = "om-parent-failed";

    await transport.emit("message", payload);

    expect(messages).toEqual([expect.objectContaining({ text: "run tests" })]);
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

  it("accepts plain owner messages including unmapped groups while rejecting non-owner, self, stale, and duplicate events", async () => {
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
          message: {
            ...recordedTextMention.event.message,
            message_id: "om-unmentioned",
            content: JSON.stringify({ text: "run tests without mention" }),
            mentions: [],
          },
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
          message: { ...recordedTextMention.event.message, message_id: "om-unmapped", chat_id: "oc-unmapped" },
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

    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({ text: "run tests without mention", mentionedBot: false });
    expect(messages[2]).toMatchObject({ chatId: "oc-unmapped" });
  });

  it("admits only the manual-task callback from an unmapped chat", async () => {
    const transport = new RecordedTransport();
    const actions: unknown[] = [];
    const adapter = createAdapterWithHandlers(transport, { cardAction: (action) => { actions.push(action.action); } });
    await adapter.connect();
    const card = (action: string) => ({
      schema: "2.0",
      header: { event_id: `evt-${action}`, create_time: "1900000" },
      event: {
        token: "card-update-token-redacted",
        operator: { open_id: "ou-owner" },
        context: { open_message_id: `om-${action}`, open_chat_id: "oc-unmapped" },
        action: { tag: "button", value: { action, requestRef: "manual-group:opaque", projectRef: "none" } },
      },
    });

    await transport.emit("cardAction", card("stop"));
    await transport.emit("cardAction", card("manual-task-create"));

    expect(actions).toEqual([{ action: "manual-task-create", requestRef: "manual-group:opaque", projectRef: "none" }]);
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

  it("joins an in-flight duplicate message to the same handler completion", async () => {
    // Break caught: acknowledging an in-flight duplicate early instead of propagating the active attempt's result.
    const transport = new RecordedTransport();
    const firstAttempt = deferred();
    const failure = new Error("message handler failed");
    let attempts = 0;
    const adapter = createAdapterWithHandlers(transport, {
      async message() {
        attempts += 1;
        if (attempts === 1) await firstAttempt.promise;
      },
    });
    await adapter.connect();

    const original = transport.emit("message", recordedTextMention);
    await vi.waitFor(() => expect(attempts).toBe(1));
    const duplicate = transport.emit("message", recordedTextMention);
    const firstDeliveries = Promise.allSettled([original, duplicate]);
    firstAttempt.reject(failure);

    const results = await firstDeliveries;
    expect(results).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(attempts).toBe(1);
  });

  it("absorbs transitive message aliases into one successful in-flight claim", async () => {
    // Break caught: leaving E2 free when E2/M1 joins E1/M1, allowing E2/M2 to invoke a second handler.
    const transport = new RecordedTransport();
    const activeAttempt = deferred();
    let attempts = 0;
    const adapter = createAdapterWithHandlers(transport, {
      async message() {
        attempts += 1;
        if (attempts === 1) await activeAttempt.promise;
      },
    });
    await adapter.connect();
    const first = recordedMessage("evt-alias-1", "om-alias-1");
    const second = recordedMessage("evt-alias-2", "om-alias-1");
    const transitive = recordedMessage("evt-alias-2", "om-alias-2");

    const firstDelivery = transport.emit("message", first);
    await vi.waitFor(() => expect(attempts).toBe(1));
    const secondDelivery = transport.emit("message", second);
    const transitiveDelivery = transport.emit("message", transitive);
    activeAttempt.resolve();

    await Promise.all([firstDelivery, secondDelivery, transitiveDelivery]);
    expect(attempts).toBe(1);

    await transport.emit("message", first);
    await transport.emit("message", second);
    await transport.emit("message", transitive);
    expect(attempts).toBe(1);
  });

  it("releases every transitive message alias when its in-flight claim fails", async () => {
    // Break caught: cleaning only the original E1/M1 keys and leaving dynamically absorbed E2/M2 poisoned.
    const transport = new RecordedTransport();
    const activeAttempt = deferred();
    const failure = new Error("aliased message handler failed");
    let attempts = 0;
    const adapter = createAdapterWithHandlers(transport, {
      async message() {
        attempts += 1;
        if (attempts === 1) await activeAttempt.promise;
      },
    });
    await adapter.connect();
    const first = recordedMessage("evt-failed-alias-1", "om-failed-alias-1");
    const second = recordedMessage("evt-failed-alias-2", "om-failed-alias-1");
    const transitive = recordedMessage("evt-failed-alias-2", "om-failed-alias-2");

    const deliveries = [
      transport.emit("message", first),
      transport.emit("message", second),
      transport.emit("message", transitive),
    ];
    await vi.waitFor(() => expect(attempts).toBe(1));
    const outcomes = Promise.allSettled(deliveries);
    activeAttempt.reject(failure);

    expect(await outcomes).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(attempts).toBe(1);

    await transport.emit("message", transitive);
    await transport.emit("message", first);
    expect(attempts).toBe(3);
  });

  it("rejects a split-token in-flight collision without disturbing either attempt", async () => {
    // Break caught: arbitrarily joining or overwriting one of two active claims when E1/M2 bridges both tokens.
    const transport = new RecordedTransport();
    const firstAttempt = deferred();
    const secondAttempt = deferred();
    const starts: string[] = [];
    const adapter = new FeishuChannelAdapter({
      appId: "cli-redacted",
      appSecret: "secret-redacted",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: {
        findActiveThreadByChatId(chatId: string) {
          return { threadId: `thr-${chatId}`, chatId, projectKey: "p-mapped" };
        },
      },
      transportFactory: () => transport,
      now: () => 2_000_000,
      handlers: {
        async message(message) {
          starts.push(message.chatId);
          if (message.chatId === "oc-first-token") await firstAttempt.promise;
          if (message.chatId === "oc-second-token") await secondAttempt.promise;
        },
      },
    });
    await adapter.connect();
    const first = recordedMessage("evt-split-1", "om-split-1", "oc-first-token");
    const second = recordedMessage("evt-split-2", "om-split-2", "oc-second-token");
    const collision = recordedMessage("evt-split-1", "om-split-2", "oc-collision");

    const firstDelivery = transport.emit("message", first);
    await vi.waitFor(() => expect(starts).toEqual(["oc-first-token"]));
    const secondDelivery = transport.emit("message", second);
    await vi.waitFor(() => expect(starts).toEqual(["oc-first-token", "oc-second-token"]));
    const collisionDelivery = transport.emit("message", collision);
    const collisionResult = expect(collisionDelivery).rejects.toMatchObject({
      name: "FeishuDedupCollisionError",
      code: "dedup_collision",
    });

    firstAttempt.resolve();
    secondAttempt.resolve();
    await Promise.all([firstDelivery, secondDelivery, collisionResult]);
    expect(starts).toEqual(["oc-first-token", "oc-second-token"]);

    await transport.emit("message", first);
    await transport.emit("message", second);
    expect(starts).toEqual(["oc-first-token", "oc-second-token"]);
  });

  it("releases event and message claims when the message handler rejects", async () => {
    // Break caught: poisoning either dedup key after failed message handling and silently swallowing its retry.
    const transport = new RecordedTransport();
    const firstFailure = new Error("message handler failed first");
    const secondFailure = new Error("message handler failed again");
    let attempts = 0;
    const adapter = createAdapterWithHandlers(transport, {
      message() {
        attempts += 1;
        if (attempts === 1) throw firstFailure;
        if (attempts === 2) throw secondFailure;
      },
    });
    await adapter.connect();

    await expect(transport.emit("message", recordedTextMention)).rejects.toBe(firstFailure);
    await expect(transport.emit("message", recordedTextMention)).rejects.toBe(secondFailure);
    await expect(transport.emit("message", recordedTextMention)).resolves.toBeUndefined();
    expect(attempts).toBe(3);
  });

  it("releases a card-action event claim when the handler rejects", async () => {
    // Break caught: treating a failed card action as completed and silently swallowing its retry.
    const transport = new RecordedTransport();
    const failure = new Error("card handler failed");
    let attempts = 0;
    const connectionStatus = vi.fn();
    const adapter = createAdapterWithHandlers(transport, {
      connectionStatus,
      cardAction() {
        attempts += 1;
        if (attempts === 1) throw failure;
      },
    });
    await adapter.connect();
    const payload = {
      schema: "2.0",
      header: { event_id: "evt-card-retry", create_time: "1900000" },
      event: {
        operator: { open_id: "ou-owner" },
        context: { open_message_id: "om-card-retry", open_chat_id: "oc-mapped" },
        action: { tag: "button", value: { action: "stop", turnId: "turn-redacted" } },
      },
    };

    await expect(transport.emit("cardAction", payload)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(connectionStatus).toHaveBeenCalledWith({ type: "error", error: failure }));
    await expect(transport.emit("cardAction", payload)).resolves.toBeUndefined();

    expect(attempts).toBe(2);
  });

  it("acknowledges a stop click before the operation completes and drains it on close", async () => {
    const transport = new RecordedTransport();
    const gate = deferred();
    const handled = vi.fn(async () => { await gate.promise; });
    const adapter = createAdapterWithHandlers(transport, { cardAction: handled });
    await adapter.connect();
    await transport.emit("cardAction", {
      schema: "2.0", header: { event_id: "evt-stop-ack", create_time: "1900000" },
      event: {
        operator: { open_id: "ou-owner" },
        context: { open_message_id: "om-stop-ack", open_chat_id: "oc-mapped" },
        token: "token-stop-ack", action: { tag: "button", value: { action: "stop", turnId: "turn-stop" } },
      },
    });
    expect(handled).toHaveBeenCalledOnce();
    let closed = false;
    const closing = adapter.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    gate.resolve();
    await closing;
    expect(closed).toBe(true);
  });

  it("releases a bot-leave event claim when the handler rejects", async () => {
    // Break caught: treating failed bot-removal cleanup as completed and suppressing the redelivery.
    const transport = new RecordedTransport();
    const failure = new Error("bot-leave handler failed");
    let attempts = 0;
    const adapter = createAdapterWithHandlers(transport, {
      botLeave() {
        attempts += 1;
        if (attempts === 1) throw failure;
      },
    });
    await adapter.connect();
    const payload = {
      schema: "2.0",
      header: { event_id: "evt-leave-retry", create_time: "1950000" },
      event: { chat_id: "oc-mapped", operator_id: { open_id: "ou-owner" } },
    };

    await expect(transport.emit("botLeave", payload)).rejects.toBe(failure);
    await expect(transport.emit("botLeave", payload)).resolves.toBeUndefined();

    expect(attempts).toBe(2);
  });

  it("delivers a later same-chat message after the preceding handler rejects", async () => {
    // Break caught: leaving a rejected queue tail that prevents subsequent distinct input in the same chat.
    const transport = new RecordedTransport();
    const firstAttempt = deferred();
    const failure = new Error("first message failed");
    const order: string[] = [];
    const adapter = createAdapterWithHandlers(transport, {
      async message(message) {
        order.push(`start:${message.messageId}`);
        if (message.messageId === "om-first-reject") await firstAttempt.promise;
        order.push(`end:${message.messageId}`);
      },
    });
    await adapter.connect();
    const firstPayload = {
      ...recordedTextMention,
      header: { ...recordedTextMention.header, event_id: "evt-first-reject" },
      event: {
        ...recordedTextMention.event,
        message: { ...recordedTextMention.event.message, message_id: "om-first-reject" },
      },
    };
    const secondPayload = {
      ...recordedTextMention,
      header: { ...recordedTextMention.header, event_id: "evt-second-after-reject" },
      event: {
        ...recordedTextMention.event,
        message: { ...recordedTextMention.event.message, message_id: "om-second-after-reject" },
      },
    };

    const firstDelivery = transport.emit("message", firstPayload);
    await vi.waitFor(() => expect(order).toEqual(["start:om-first-reject"]));
    const secondDelivery = transport.emit("message", secondPayload);
    const firstResult = expect(firstDelivery).rejects.toBe(failure);
    firstAttempt.reject(failure);

    await Promise.all([firstResult, secondDelivery]);
    expect(order).toEqual([
      "start:om-first-reject",
      "start:om-second-after-reject",
      "end:om-second-after-reject",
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
        token: "card-update-token-redacted",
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
        updateToken: "card-update-token-redacted",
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

  it("keeps dropdown options and form values in normalized card actions", async () => {
    const { adapter, transport, cardActions } = createHarness();
    await adapter.connect();
    await transport.emit("cardAction", {
      schema: "2.0",
      header: { event_id: "evt-form", create_time: "1900000" },
      event: {
        operator: { open_id: "ou-owner" },
        context: { open_message_id: "om-settings", open_chat_id: "oc-mapped" },
        action: {
          tag: "button",
          value: { action: "task-settings-save", model: "gpt-fast" },
          option: "gpt-fast",
          form_value: { effort: "high", serviceTier: "fast" },
        },
      },
    });
    expect(cardActions[0]).toMatchObject({
      messageId: "om-settings",
      action: { action: "task-settings-save", model: "gpt-fast", option: "gpt-fast", effort: "high", serviceTier: "fast" },
    });
  });

  it("stops transport acceptance before draining admitted work and ignores late callbacks", async () => {
    // Break caught: a closing WebSocket accepts another delivery after drain
    // starts, or omits the SDK stop call entirely.
    const transport = new RecordedTransport();
    const gate = deferred();
    const handled = vi.fn(async () => { await gate.promise; });
    const adapter = createAdapterWithHandlers(transport, { message: handled });
    await adapter.connect();
    const first = transport.emit("message", recordedMessage("evt-close-1", "om-close-1"));
    await vi.waitFor(() => expect(handled).toHaveBeenCalledOnce());
    const closing = adapter.close();
    expect(transport.stop).toHaveBeenCalledOnce();
    await transport.emit("message", recordedMessage("evt-close-2", "om-close-2"));
    expect(handled).toHaveBeenCalledOnce();
    gate.resolve();
    await Promise.all([first, closing]);
  });

  it("drains a callback already blocked in asynchronous normalize before close resolves", async () => {
    // Break caught: close snapshots only chat serialization and returns while
    // an already accepted SDK callback has not yet finished normalize.
    const transport = new RecordedTransport();
    let rejectNormalize!: (reason: unknown) => void;
    const normalizePending = new Promise<never>((_resolve, reject) => { rejectNormalize = reject; });
    const adapter = new FeishuChannelAdapter({
      appId: "cli-redacted", appSecret: "secret-redacted", ownerOpenId: "ou-owner", botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr", chatId: "oc-mapped", projectKey: "p" }) },
      transportFactory: () => transport,
      normalizeMessage: () => normalizePending,
      handlers: { message: vi.fn() },
    });
    await adapter.connect();
    const event = transport.emit("message", recordedMessage("evt-normalize", "om-normalize"));
    const closing = adapter.close();
    expect(transport.stop).toHaveBeenCalledOnce();
    let settled = false;
    void closing.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    rejectNormalize(new Error("normalize failed"));
    await Promise.all([event, closing]);
  });
});
