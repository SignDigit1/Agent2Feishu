import { describe, expect, it, vi } from "vitest";

import {
  FeishuHistoryPoller,
  createOfficialFeishuHistoryApi,
  createOfficialFeishuQuotedMessageResolver,
  type FeishuHistoryItem,
} from "../src/feishu-history-poller.js";

class ManualTimers {
  callback: (() => void) | undefined;
  readonly clearInterval = vi.fn();
  readonly handle = { unref: vi.fn() } as unknown as ReturnType<typeof setInterval>;

  setInterval = (callback: () => void): ReturnType<typeof setInterval> => {
    this.callback = callback;
    return this.handle;
  };

  tick(): void {
    this.callback?.();
  }
}

function textMessage(input: {
  messageId: string;
  createdAt: number;
  senderId?: string;
  mentionBot?: boolean;
  text?: string;
  parentId?: string;
}): FeishuHistoryItem {
  return {
    message_id: input.messageId,
    ...(input.parentId === undefined ? {} : { parent_id: input.parentId }),
    chat_id: "oc-active",
    msg_type: "text",
    create_time: String(input.createdAt),
    sender: { id: input.senderId ?? "ou-owner", id_type: "open_id", sender_type: "user" },
    body: { content: JSON.stringify({ text: input.text ?? "@_user_1 测试" }) },
    mentions: input.mentionBot === false
      ? []
      : [{ key: "_user_1", id: "ou-bot", id_type: "open_id", name: "Codex" }],
  };
}

describe("FeishuHistoryPoller", () => {
  it("slows idle groups and promotes them immediately when activity changes", async () => {
    let now = 10 * 24 * 60 * 60_000;
    const activity = new Map([["hot", now], ["warm", now - 2 * 60 * 60_000], ["idle", now - 2 * 24 * 60 * 60_000]]);
    const listMessages = vi.fn(async () => ({ items: [], hasMore: false }));
    const poller = new FeishuHistoryPoller({ ownerOpenId: "owner", botOpenId: "bot", mappingLookup: { findActiveThreadByChatId: () => null },
      listActiveChatIds: () => ["hot", "warm", "idle"], listChatActivity: () => activity, listMessages, onMessage: vi.fn(), now: () => now, timers: new ManualTimers() });
    await poller.flush();
    listMessages.mockClear();
    now += 5_000;
    await poller.flush();
    expect(listMessages.mock.calls.map(call => call[0].chatId)).toEqual(["hot"]);
    listMessages.mockClear();
    now += 60_000;
    await poller.flush();
    expect(listMessages.mock.calls.map(call => call[0].chatId)).toEqual(["hot", "warm"]);
    listMessages.mockClear();
    activity.set("idle", now);
    await poller.flush();
    expect(listMessages.mock.calls.map(call => call[0].chatId)).toEqual(["idle"]);
    await poller.close();
  });

  it("covers 414 same-day groups within a minute while preserving the HTTP request budget", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10 * 24 * 60 * 60_000);
      const chats = Array.from({ length: 414 }, (_, index) => `oc-${index}`);
      const activity = new Map(chats.map((chatId, index) => [chatId, Date.now() - (index < 4 ? 0 : 2 * 60 * 60_000)]));
      const calls: Array<{ chatId: string; time: number }> = [];
      const poller = new FeishuHistoryPoller({ ownerOpenId: "owner", botOpenId: "bot", mappingLookup: { findActiveThreadByChatId: () => null },
        listActiveChatIds: () => chats, listChatActivity: () => activity, onMessage: vi.fn(), timers: new ManualTimers(),
        listMessages: async input => { calls.push({ chatId: input.chatId, time: Date.now() }); return { items: [], hasMore: false }; } });
      for (let batch = 0; batch < 12; batch++) {
        const work = poller.flush();
        await vi.advanceTimersByTimeAsync(5_000);
        await work;
      }
      expect(new Set(calls.map(call => call.chatId)).size).toBe(414);
      expect(calls.length).toBeLessThanOrEqual(480);
      for (const call of calls) expect(calls.filter(other => other.time >= call.time && other.time < call.time + 1_000).length).toBeLessThanOrEqual(8);
      await poller.close();
    } finally { vi.useRealTimers(); }
  });

  it("rate-limits pagination too, without dropping the remaining pages", async () => {
    vi.useFakeTimers();
    try {
      const calls: number[] = [];
      const poller = new FeishuHistoryPoller({ ownerOpenId: "owner", botOpenId: "bot", mappingLookup: { findActiveThreadByChatId: () => null },
        listActiveChatIds: () => ["one", "two"], onMessage: vi.fn(), timers: new ManualTimers(),
        listMessages: async input => {
          calls.push(Date.now()); const page = Number(input.pageToken ?? "0");
          return { items: [], hasMore: page < 5, pageToken: String(page + 1) };
        } });
      const work = poller.flush();
      await vi.advanceTimersByTimeAsync(2_000);
      await work;
      expect(calls).toHaveLength(12);
      expect(calls.filter(time => time < calls[0]! + 1_000)).toHaveLength(8);
      await poller.close();
    } finally { vi.useRealTimers(); }
  });

  it("polls recent chats first and rotates a bounded history-recovery batch", async () => {
    // Break caught: polling every mapped group every five seconds overloads
    // Feishu and makes both the fallback and normal sends less reliable.
    const chats = Array.from({ length: 20 }, (_, index) => `oc-${index}`);
    let now = 100_000;
    const listMessages = vi.fn(async () => ({ items: [], hasMore: false }));
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => null },
      listActiveChatIds: () => chats,
      listMessages,
      onMessage: vi.fn(),
      now: () => now,
      timers: new ManualTimers(),
      maxChatsPerPoll: 8,
    });

    await poller.flush();
    const first = listMessages.mock.calls.map((call) => call[0].chatId);
    expect(first).toEqual(["oc-0", "oc-1", "oc-2", "oc-3", "oc-4", "oc-5", "oc-6", "oc-7"]);

    listMessages.mockClear();
    now += 5_000;
    await poller.flush();
    const second = listMessages.mock.calls.map((call) => call[0].chatId);
    // Rate-limited requests resume independently, but selection remains fair.
    expect(second).toHaveLength(8);
    expect(second).toEqual(expect.arrayContaining(["oc-0", "oc-1", "oc-2", "oc-3", "oc-8", "oc-9", "oc-10", "oc-11"]));
    await poller.close();
  });

  it("continues polling healthy chats when one history request never settles", async () => {
    // Break caught: one hung Feishu history request keeps the global poll
    // promise pending forever, so every other task group stops receiving.
    const onMessage = vi.fn(async () => undefined);
    let active = 0;
    let maximumActive = 0;
    const listMessages = vi.fn(async (input: { chatId: string }) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (input.chatId === "oc-hung") return new Promise<never>(() => undefined);
      active -= 1;
      return {
        items: input.chatId === "oc-healthy"
          ? [{ ...textMessage({ messageId: "om-healthy", createdAt: 100_000 }), chat_id: input.chatId }]
          : [],
        hasMore: false,
      };
    });
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: (chatId) => ({ threadId: `thr-${chatId}`, chatId, projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-hung", "oc-empty", "oc-healthy"],
      listMessages,
      onMessage,
      now: () => 100_000,
      timers: new ManualTimers(),
      requestTimeoutMs: 10,
      maxConcurrentChats: 2,
    });

    const completed = await Promise.race([
      poller.flush().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);

    expect(completed).toBe(true);
    expect(maximumActive).toBeLessThanOrEqual(2);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ messageId: "om-healthy", chatId: "oc-healthy" }));
  });

  it("retries a chat after its previous request timed out and ignores that stale attempt", async () => {
    let releaseStale!: (page: { items: FeishuHistoryItem[]; hasMore: false }) => void;
    const stale = new Promise<{ items: FeishuHistoryItem[]; hasMore: false }>((resolve) => { releaseStale = resolve; });
    const onMessage = vi.fn(async () => undefined);
    const listMessages = vi.fn()
      .mockImplementationOnce(async () => stale)
      .mockImplementationOnce(async () => ({
        items: [textMessage({ messageId: "om-retried", createdAt: 100_000 })],
        hasMore: false,
      }));
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-active"],
      listMessages,
      onMessage,
      now: () => 100_000,
      timers: new ManualTimers(),
      requestTimeoutMs: 5,
    });

    await poller.flush();
    await poller.flush();
    expect(listMessages).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ messageId: "om-retried" }));

    releaseStale({ items: [textMessage({ messageId: "om-stale", createdAt: 100_000 })], hasMore: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(onMessage).toHaveBeenCalledOnce();
    await poller.close();
  });

  it("looks back fifteen minutes on startup so messages sent during a restart are recovered", async () => {
    // Break caught: resetting the polling watermark to the exact process start
    // permanently skips messages sent while the bridge was restarting.
    const now = 1_000_000;
    const onMessage = vi.fn(async () => undefined);
    const listMessages = vi.fn(async () => ({
      items: [textMessage({ messageId: "om-during-restart", createdAt: now - 5 * 60_000 })],
      hasMore: false,
    }));
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-active"],
      listMessages,
      onMessage,
      now: () => now,
      timers: new ManualTimers(),
      startupLookbackMs: 15 * 60_000,
    });

    await poller.flush();

    expect(listMessages).toHaveBeenCalledWith(expect.objectContaining({ startTimeSeconds: "100" }));
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ messageId: "om-during-restart" }));
  });

  it("maps the official SDK history request and response", async () => {
    // Break caught: production queries the wrong container/time direction or
    // drops the pagination token returned by Feishu.
    const item = textMessage({ messageId: "om-sdk", createdAt: 12_000 });
    const list = vi.fn(async () => ({ code: 0, data: { items: [item], has_more: true, page_token: "next" } }));
    const api = createOfficialFeishuHistoryApi({ im: { v1: { message: { list } } } } as never);

    await expect(api.listMessages({
      chatId: "oc-active",
      startTimeSeconds: "10",
      endTimeSeconds: "15",
      pageToken: "page-1",
    })).resolves.toEqual({ items: [item], hasMore: true, pageToken: "next" });
    expect(list).toHaveBeenCalledWith({ params: {
      container_id_type: "chat",
      container_id: "oc-active",
      start_time: "10",
      end_time: "15",
      sort_type: "ByCreateTimeAsc",
      page_size: 50,
      page_token: "page-1",
    } });
  });

  it("forwards new owner text messages from active chats without requiring a mention", async () => {
    // Break caught: the WebSocket is silent and the fallback either replays
    // old history, rejects a plain owner message, or admits a non-owner message.
    let now = 10_000;
    const timers = new ManualTimers();
    const onMessage = vi.fn(async () => undefined);
    const pages = [
      { items: [textMessage({ messageId: "om-old", createdAt: 9_999 })], hasMore: false },
      {
        items: [
          textMessage({ messageId: "om-owner", createdAt: 12_000 }),
          textMessage({ messageId: "om-other", createdAt: 12_001, senderId: "ou-other" }),
          textMessage({ messageId: "om-plain", createdAt: 12_002, mentionBot: false, text: "普通消息" }),
        ],
        hasMore: false,
      },
    ];
    const listMessages = vi.fn(async () => pages.shift() ?? { items: [], hasMore: false });
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-active"],
      listMessages,
      onMessage,
      now: () => now,
      timers,
      startupLookbackMs: 0,
    });

    await poller.start();
    expect(onMessage).not.toHaveBeenCalled();

    timers.tick();
    await poller.flush();
    expect(onMessage).not.toHaveBeenCalled();

    now = 15_000;
    timers.tick();
    await poller.flush();

    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenNthCalledWith(1, {
      eventId: "poll:om-owner",
      messageId: "om-owner",
      chatId: "oc-active",
      senderOpenId: "ou-owner",
      text: "测试",
      mentionedBot: true,
      createdAt: 12_000,
      attachments: [],
    });
    expect(onMessage).toHaveBeenNthCalledWith(2, {
      eventId: "poll:om-plain",
      messageId: "om-plain",
      chatId: "oc-active",
      senderOpenId: "ou-owner",
      text: "普通消息",
      mentionedBot: false,
      createdAt: 12_002,
      attachments: [],
    });
    await poller.close();
  });

  it("recovers rich text, images, and files missed by the WebSocket", async () => {
    const onMessage = vi.fn(async () => undefined);
    const base = {
      chat_id: "oc-active",
      create_time: "10000",
      sender: { id: "ou-owner", id_type: "open_id", sender_type: "user" },
    } as const;
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-active"],
      listMessages: vi.fn(async () => ({
        items: [
          {
            ...base,
            message_id: "om-post",
            msg_type: "post",
            body: { content: JSON.stringify({ zh_cn: { title: "检查结果", content: [[{ tag: "text", text: "第一行" }], [{ tag: "img", image_key: "img-post" }]] } }) },
          },
          {
            ...base,
            message_id: "om-image",
            msg_type: "image",
            body: { content: JSON.stringify({ image_key: "img-standalone" }) },
          },
          {
            ...base,
            message_id: "om-file",
            msg_type: "file",
            body: { content: JSON.stringify({ file_key: "file-standalone", file_name: "report.pdf" }) },
          },
        ],
        hasMore: false,
      })),
      onMessage,
      now: () => 10_000,
      timers: new ManualTimers(),
    });

    await poller.start();
    await poller.flush();

    expect(onMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({
      text: "检查结果\n第一行",
      attachments: [{ fileKey: "img-post", name: "image", mimeType: "image/*", sizeBytes: null }],
    }));
    expect(onMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
      text: "",
      attachments: [{ fileKey: "img-standalone", name: "image", mimeType: "image/*", sizeBytes: null }],
    }));
    expect(onMessage).toHaveBeenNthCalledWith(3, expect.objectContaining({
      text: "",
      attachments: [{ fileKey: "file-standalone", name: "report.pdf", mimeType: null, sizeBytes: null }],
    }));
    await poller.close();
  });

  it("preserves quoted-message context in the history fallback", async () => {
    const onMessage = vi.fn(async () => undefined);
    const resolveQuotedMessage = vi.fn(async () => "历史引用");
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-active"],
      listMessages: vi.fn(async () => ({
        items: [textMessage({ messageId: "om-quoted", parentId: "om-parent", createdAt: 10_000 })],
        hasMore: false,
      })),
      resolveQuotedMessage,
      onMessage,
      now: () => 10_000,
      timers: new ManualTimers(),
    });

    await poller.start();
    await poller.flush();

    expect(resolveQuotedMessage).toHaveBeenCalledWith("om-parent");
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: "引用的飞书消息：\n> 历史引用\n\n当前输入：\n测试",
    }));
    await poller.close();
  });

  it("reads the visible body from a quoted Codex reply card", async () => {
    const get = vi.fn(async () => ({
      code: 0,
      data: { items: [{
        msg_type: "interactive",
        body: { content: JSON.stringify({
          body: { elements: [{ tag: "markdown", element_id: "reply_body", content: "quoted Codex reply" }] },
        }) },
      }] },
    }));
    const resolve = createOfficialFeishuQuotedMessageResolver({ im: { v1: { message: { get } } } } as never);

    await expect(resolve("om-parent")).resolves.toBe("quoted Codex reply");
    expect(get).toHaveBeenCalledWith({
      path: { message_id: "om-parent" },
      params: { user_id_type: "open_id", card_msg_content_type: "user_card_content" },
    });
  });

  it("deduplicates overlapping pages by message id", async () => {
    // Break caught: the one-second overlap invokes Codex repeatedly for the
    // same history item on every poll.
    let now = 20_000;
    const timers = new ManualTimers();
    const message = textMessage({ messageId: "om-same", createdAt: 21_000 });
    const onMessage = vi.fn(async () => undefined);
    const listMessages = vi.fn(async () => ({ items: [message], hasMore: false }));
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-active"],
      listMessages,
      onMessage,
      now: () => now,
      timers,
    });

    await poller.start();
    now = 25_000;
    timers.tick();
    await poller.flush();
    timers.tick();
    await poller.flush();

    expect(onMessage).toHaveBeenCalledOnce();
    await poller.close();
  });

  it("isolates API failures and drains an in-flight poll before closing", async () => {
    // Break caught: a history API error stops the WebSocket bridge, or close
    // returns while an accepted history callback can still start a turn.
    const timers = new ManualTimers();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const warn = vi.fn();
    const onMessage = vi.fn(async () => undefined);
    let calls = 0;
    const listMessages = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("temporary");
      await pending;
      return { items: [textMessage({ messageId: "om-closing", createdAt: 30_000 })], hasMore: false };
    });
    const poller = new FeishuHistoryPoller({
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      mappingLookup: { findActiveThreadByChatId: () => ({ threadId: "thr-active", chatId: "oc-active", projectKey: "p-active" }) },
      listActiveChatIds: () => ["oc-active"],
      listMessages,
      onMessage,
      now: () => 30_000,
      timers,
      warn,
    });

    await poller.start();
    timers.tick();
    await poller.flush();
    expect(warn).toHaveBeenCalledOnce();
    timers.tick();
    const close = poller.close();
    let closed = false;
    void close.then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);

    release();
    await close;
    expect(onMessage).not.toHaveBeenCalled();
    expect(timers.clearInterval).toHaveBeenCalledWith(timers.handle);
  });
});
