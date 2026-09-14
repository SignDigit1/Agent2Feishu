import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { SyncStore } from "@codex-feishu/core/store";

import {
  createOfficialApprovalCardMessageSender,
  createOfficialApprovalActionTokenUpdater,
  createOfficialApprovalCardUpdater,
  createOfficialDesktopOutboundSender,
  createOfficialMessageExistenceChecker,
  createOfficialTaskSettingsPinner,
} from "../src/feishu-outbound.js";
import { UserAuthorizationRequiredError } from "../src/feishu-user-auth.js";

describe("official desktop outbound sender", () => {
  it.each([true, false])("uses the existing reminder policy for safety review: %s", async (mention) => {
    const create = vi.fn(async () => ({ code: 0, data: { message_id: "om-notification" } }));
    const update = vi.fn(async () => ({ code: 0, data: {} }));
    const shouldMentionOwner = vi.fn(async () => mention);
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create, reply: vi.fn(async () => ({ code: 0, data: { message_id: "om-card" } })) } } },
      cardkit: { v1: {
        card: { create: vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } })), update },
        cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) },
      } },
    } as never, undefined, { ownerOpenId: "ou-owner", shouldMentionOwner });
    const stream = await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-review", sourceMessageId: "om-source", idempotencyKey: "review-1" });
    await stream.terminate!("failed", "完整审查内容", { title: "安全审查暂停", notify: true });
    expect(shouldMentionOwner).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(mention ? 1 : 0);
    expect(JSON.stringify(update.mock.calls)).toContain("安全审查暂停");
  });

  it("embeds the selected owner mention in the initially sent approval card", async () => {
    const createMessage = vi.fn(async () => ({ code: 0, data: { message_id: "om-approval" } }));
    const createCard = vi.fn(async () => ({ code: 0, data: { card_id: "card-approval" } }));
    const sender = createOfficialApprovalCardMessageSender({
      im: { v1: { message: { create: createMessage } } },
      cardkit: { v1: { card: { create: createCard } } },
    } as never);
    const card = {
      schema: "2.0" as const,
      config: { update_multi: true as const },
      header: { template: "orange" as const, title: { tag: "plain_text" as const, content: "等待 Codex 授权" } },
      body: { elements: [] },
    };

    await expect(sender({ chatId: "oc-1", card, idempotencyKey: "approval-1", mentionOpenId: "ou-owner" }))
      .resolves.toEqual({ messageId: "om-approval", cardId: "card-approval" });

    expect(createMessage).toHaveBeenCalledOnce();
    expect(JSON.parse(createCard.mock.calls[0]?.[0].data.data as string)).toMatchObject({
      body: { elements: [{ tag: "markdown", content: '<at id="ou-owner"></at> 有操作等待批准' }] },
    });
  });

  it("does not mention the owner for non-approval cards", async () => {
    const createMessage = vi.fn(async () => ({ code: 0, data: { message_id: "om-settings" } }));
    const createCard = vi.fn(async () => ({ code: 0, data: { card_id: "card-settings" } }));
    const sender = createOfficialApprovalCardMessageSender({
      im: { v1: { message: { create: createMessage } } },
      cardkit: { v1: { card: { create: createCard } } },
    } as never);
    const card = {
      schema: "2.0" as const,
      config: { update_multi: true as const },
      header: { template: "blue" as const, title: { tag: "plain_text" as const, content: "任务设置" } },
      body: { elements: [] },
    };

    await sender({ chatId: "oc-1", card, idempotencyKey: "settings-1" });

    expect(createMessage).toHaveBeenCalledOnce();
    expect(createCard.mock.calls[0]?.[0].data.data).not.toContain("<at id=");
  });

  it("updates the CardKit entity behind an approval message", async () => {
    // Break caught: patching the interactive message wrapper leaves the
    // CardKit entity (and therefore the visible Feishu card) unchanged.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const cardUpdate = vi.fn(async () => ({ code: 0, data: {} }));
      const update = createOfficialApprovalCardUpdater({
        cardkit: { v1: { card: { update: cardUpdate } } },
      } as never);
      const card = {
        schema: "2.0" as const,
        config: { update_multi: true as const },
        header: { template: "blue" as const, title: { tag: "plain_text" as const, content: "任务设置" } },
        body: { elements: [] },
      };
      // The updater can live much longer than the card. CardKit silently
      // ignores a sequence equal to the card's creation-second version.
      vi.setSystemTime(2_000_000);
      await update({ messageId: "om-settings", cardId: "card-settings", card });
      expect(cardUpdate).toHaveBeenCalledWith({
        path: { card_id: "card-settings" },
        data: {
          card: { type: "card_json", data: JSON.stringify(card) },
          sequence: expect.any(Number),
          uuid: expect.stringMatching(/^[a-f0-9]{50}$/u),
        },
      });
      expect(cardUpdate.mock.calls[0]?.[0].data.sequence).toBeGreaterThan(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces an interacted approval card through its one-time action token", async () => {
    const request = vi.fn(async () => ({ code: 0, data: {} }));
    const update = createOfficialApprovalActionTokenUpdater({ request } as never);
    const card = {
      schema: "2.0" as const,
      config: { update_multi: true as const },
      header: { template: "green" as const, title: { tag: "plain_text" as const, content: "已允许" } },
      body: { elements: [{ tag: "markdown" as const, content: "任务正在运行…" }] },
    };

    await expect(update({ token: "token-redacted", card })).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledWith({
      method: "POST",
      url: "open-apis/interactive/v1/card/update",
      data: { token: "token-redacted", card },
    });
  });

  it("checks the persisted card and pins it with the official chat top-notice API", async () => {
    const get = vi.fn(async () => ({ code: 0, data: { items: [{ message_id: "om-settings", deleted: false }] } }));
    const putTopNotice = vi.fn(async () => ({ code: 0, data: {} }));
    const client = { im: { v1: { message: { get }, chatTopNotice: { putTopNotice } } } } as never;

    await expect(createOfficialMessageExistenceChecker(client)("om-settings")).resolves.toBe(true);
    await createOfficialTaskSettingsPinner(client)({ chatId: "oc-1", messageId: "om-settings" });

    expect(get).toHaveBeenCalledWith({ path: { message_id: "om-settings" } });
    expect(putTopNotice).toHaveBeenCalledWith({
      path: { chat_id: "oc-1" },
      data: { chat_top_notice: [{ action_type: "1", message_id: "om-settings" }] },
    });
  });

  it("treats deleted cards as absent but malformed existence responses as unknown", async () => {
    const deleted = createOfficialMessageExistenceChecker({
      im: { v1: { message: { get: vi.fn(async () => ({ code: 0, data: { items: [{ message_id: "om-settings", deleted: true }] } })) } } },
    } as never);
    const malformed = createOfficialMessageExistenceChecker({
      im: { v1: { message: { get: vi.fn(async () => ({ code: 0, data: {} })) } } },
    } as never);

    await expect(deleted("om-settings")).resolves.toBe(false);
    await expect(malformed("om-settings")).rejects.toThrow("malformed response");
  });

  it("ensures the persistent settings card before opening the first reply stream", async () => {
    const order: string[] = [];
    const ensureTaskSettings = vi.fn(async () => { order.push("settings"); });
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: {
        create: vi.fn(async () => ({ code: 0, data: { message_id: "om-request" } })),
        reply: vi.fn(async () => { order.push("reply"); return { code: 0, data: { message_id: "om-card" } }; }),
      } } },
      cardkit: { v1: {
        card: { create: vi.fn(async () => { order.push("card"); return { code: 0, data: { card_id: "card-1" } }; }), update: vi.fn(), settings: vi.fn() },
        cardElement: { content: vi.fn() },
      } },
    } as never, undefined, undefined, { ensureTaskSettings });

    await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-1", sourceMessageId: "om-source", idempotencyKey: "reply-1" });

    expect(ensureTaskSettings).toHaveBeenCalledWith("oc-1");
    expect(order[0]).toBe("settings");
  });

  it("does not delay a reply while an existing settings card is refreshed", async () => {
    const store = SyncStore.open(":memory:");
    const intentKey = `task-settings-card:${createHash("sha256").update("oc-existing").digest("hex")}`;
    store.recordOutboundIntent({ idempotencyKey: intentKey, kind: "task-settings-card", payload: {} });
    store.setOutboundIntentResult(intentKey, { messageId: "om-settings", pinned: true });
    let finishRefresh!: () => void;
    const ensureTaskSettings = vi.fn(() => new Promise<void>((resolve) => { finishRefresh = resolve; }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create: vi.fn(), reply: vi.fn() } } },
      cardkit: { v1: { card: { create: vi.fn(), update: vi.fn(), settings: vi.fn() }, cardElement: { content: vi.fn() } } },
    } as never, store, undefined, { ensureTaskSettings });

    await expect(sender.createReplyStream({
      chatId: "oc-existing",
      turnId: "turn-existing",
      sourceMessageId: "om-source",
      idempotencyKey: "reply-existing",
    })).resolves.toBeDefined();

    expect(ensureTaskSettings).toHaveBeenCalledWith("oc-existing");
    finishRefresh();
    await Promise.resolve();
    store.close();
  });

  it("ensures an existing task chat is muted before sending a desktop request", async () => {
    // Break caught: a mapped historical chat receives another visible Codex
    // message without first applying the owner's mute setting.
    const order: string[] = [];
    const ensureChatMuted = vi.fn(async (chatId: string) => { order.push(`mute:${chatId}`); });
    const create = vi.fn(async () => ({ code: 0, data: { message_id: "om-bot" } }));
    const sendDesktopRequestAsUser = vi.fn(async () => {
      order.push("message");
      return { messageId: "om-user" };
    });
    const recordDesktopMirrorMessage = vi.fn(() => { order.push("record"); });
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create } } },
      cardkit: { v1: { card: {}, cardElement: {} } },
    } as never, { recordDesktopMirrorMessage } as never, {
      ownerOpenId: "ou-owner",
      shouldMentionOwner: async () => false,
      ensureChatMuted,
      sendDesktopRequestAsUser,
    });

    await expect(sender.sendDesktopRequest({
      chatId: "oc-existing",
      turnId: "turn-1",
      text: "继续",
      idempotencyKey: "desktop-request:thr-1:turn-1",
    })).resolves.toEqual({ messageId: "om-user" });

    expect(order).toEqual(["mute:oc-existing", "message", "record"]);
    expect(recordDesktopMirrorMessage).toHaveBeenCalledWith("om-user");
    expect(sendDesktopRequestAsUser).toHaveBeenCalledWith({
      chatId: "oc-existing",
      text: "继续",
      uuid: expect.stringMatching(/^[a-f0-9]{50}$/u),
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("uses the bot to remind once globally when desktop user authorization must be renewed", async () => {
    const create = vi.fn(async () => ({ code: 0, data: { message_id: "om-reminder" } }));
    const sendDesktopRequestAsUser = vi.fn(async () => { throw new UserAuthorizationRequiredError(); });
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create } } },
      cardkit: { v1: { card: {}, cardElement: {} } },
    } as never, undefined, {
      ownerOpenId: "ou-owner",
      shouldMentionOwner: async () => false,
      sendDesktopRequestAsUser,
    });

    await expect(sender.sendDesktopRequest({
      chatId: "oc-existing",
      turnId: "turn-1",
      text: "第一条",
      idempotencyKey: "desktop-request:thr-1:turn-1",
    })).rejects.toBeInstanceOf(UserAuthorizationRequiredError);
    await expect(sender.sendDesktopRequest({
      chatId: "oc-another",
      turnId: "turn-2",
      text: "第二条",
      idempotencyKey: "desktop-request:thr-1:turn-2",
    })).rejects.toBeInstanceOf(UserAuthorizationRequiredError);

    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({
      data: {
        receive_id: "oc-existing",
        msg_type: "text",
        content: JSON.stringify({
          text: "飞书用户身份授权已失效，电脑端输入暂未同步。请在 Mac 菜单栏的「Codex Feishu Sync」中选择「重新授权飞书用户身份…」。授权完成后会自动恢复。",
        }),
        uuid: expect.stringMatching(/^[a-f0-9]{50}$/u),
      },
      params: { receive_id_type: "chat_id" },
    });
  });

  it("keeps delivering when ensuring mute fails", async () => {
    // Break caught: an expired user token prevents the Codex message itself
    // from reaching Feishu.
    const create = vi.fn(async () => ({ code: 0, data: { message_id: "om-1" } }));
    const onMuteError = vi.fn(() => { throw new Error("warning sink unavailable"); });
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create } } },
      cardkit: { v1: { card: {}, cardElement: {} } },
    } as never, undefined, {
      ownerOpenId: "ou-owner",
      shouldMentionOwner: async () => false,
      ensureChatMuted: async () => { throw new Error("token unavailable"); },
      onMuteError,
    });

    await expect(sender.sendDesktopRequest({
      chatId: "oc-existing",
      turnId: "turn-1",
      text: "继续",
      idempotencyKey: "desktop-request:thr-1:turn-1",
    })).resolves.toEqual({ messageId: "om-1" });

    expect(create).toHaveBeenCalledOnce();
    expect(onMuteError).toHaveBeenCalledOnce();
  });

  it("ensures an existing task chat is muted before every processing and final reply mutation", async () => {
    // Break caught: a stream checks mute only when it opens, then its later
    // final CardKit update is sent after the user has unmuted the chat.
    const order: string[] = [];
    const ensureChatMuted = vi.fn(async () => { order.push("mute"); });
    const remote = (operation: string, response: unknown) => vi.fn(async () => {
      order.push(operation);
      return response;
    });
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: {
        create: remote("message.create", { code: 0, data: { message_id: "om-card" } }),
        reply: remote("message.reply", { code: 0, data: { message_id: "om-card" } }),
      } } },
      cardkit: { v1: {
        card: {
          create: remote("card.create", { code: 0, data: { card_id: "card-1" } }),
          update: remote("card.update", { code: 0, data: {} }),
          settings: remote("card.settings", { code: 0, data: {} }),
        },
        cardElement: { content: remote("cardElement.content", { code: 0, data: {} }) },
      } },
    } as never, undefined, {
      ownerOpenId: "ou-owner",
      shouldMentionOwner: async () => false,
      ensureChatMuted,
    });

    const stream = await sender.createReplyStream({
      chatId: "oc-existing",
      turnId: "turn-1",
      sourceMessageId: "om-request",
      idempotencyKey: "desktop-reply:thr-1:turn-1",
    });
    await stream.append("最终回复");
    await stream.finish();

    const remoteIndexes = order.flatMap((entry, index) => entry === "mute" ? [] : [index]);
    expect(remoteIndexes.length).toBeGreaterThan(1);
    expect(remoteIndexes.every((index) => order[index - 1] === "mute")).toBe(true);
    expect(ensureChatMuted).toHaveBeenCalledWith("oc-existing");
  });

  it("evaluates the selected mention policy at terminal delivery, not while processing", async () => {
    // Break caught: adding @ only by editing the existing card is visible but
    // does not deliver a new Feishu notification to the muted chat owner.
    const shouldMentionOwner = vi.fn(async () => true);
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-notification" } }));
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } }));
    const cardUpdate = vi.fn(async () => ({ code: 0, data: {} }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create: messageCreate, reply: vi.fn(async () => ({ code: 0, data: { message_id: "om-card" } })) } } },
      cardkit: { v1: { card: { create: cardCreate, update: cardUpdate, settings: vi.fn(async () => ({ code: 0, data: {} })) }, cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) } } },
    } as never, undefined, { ownerOpenId: "ou-owner", shouldMentionOwner });

    const stream = await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-mention", sourceMessageId: "om-source", idempotencyKey: "reply-mention" });
    expect(shouldMentionOwner).not.toHaveBeenCalled();
    expect(messageCreate).not.toHaveBeenCalled();
    await stream.append("Final reply");
    await stream.finish();

    expect(shouldMentionOwner).toHaveBeenCalledOnce();
    expect(cardUpdate.mock.calls.some((call) => call[0].data.card.data.includes('<at id=\\"ou-owner\\"></at>'))).toBe(false);
    expect(messageCreate).toHaveBeenCalledOnce();
    expect(messageCreate).toHaveBeenCalledWith({
      data: {
        receive_id: "oc-1",
        msg_type: "text",
        content: JSON.stringify({ text: '<at user_id="ou-owner">你</at>' }),
        uuid: expect.stringMatching(/^[a-f0-9]{50}$/u),
      },
      params: { receive_id_type: "chat_id" },
    });
  });

  it("updates one persisted processing card into the final reply without creating another visible message", async () => {
    const store = SyncStore.open(":memory:");
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-request" } }));
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om-card" } }));
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } }));
    const cardUpdate = vi.fn(async () => ({ code: 0, data: {} }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create: messageCreate, reply } } },
      cardkit: { v1: { card: { create: cardCreate, update: cardUpdate, settings: vi.fn(async () => ({ code: 0, data: {} })) }, cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) } } },
    } as never, store);

    await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-1", sourceMessageId: "om-request", idempotencyKey: "reply-1" });
    await sender.updateStage?.({ chatId: "oc-1", turnId: "turn-1", label: "正在处理" });
    const final = await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-1", sourceMessageId: "om-request", idempotencyKey: "reply-1" });
    await final.append("Final reply");
    await final.finish();

    expect(cardCreate).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledOnce();
    expect(cardUpdate.mock.calls.some((call) => call[0].data.card.data.includes("Final reply"))).toBe(true);
    store.close();
  });

  it("continues a persisted card sequence after the bridge restarts", async () => {
    // Break caught: a restarted bridge begins an existing card at sequence 1,
    // so Feishu rejects the final reply after a processing update already used it.
    const store = SyncStore.open(":memory:");
    let acceptedSequence = 0;
    const mutate = vi.fn(async (input: { data: { sequence: number } }) => {
      if (input.data.sequence <= acceptedSequence) {
        return { code: 300317, msg: "sequence number compare failed" };
      }
      acceptedSequence = input.data.sequence;
      return { code: 0, data: {} };
    });
    const client = {
      im: { v1: { message: {
        create: vi.fn(async () => ({ code: 0, data: { message_id: "om-request" } })),
        reply: vi.fn(async () => ({ code: 0, data: { message_id: "om-card" } })),
      } } },
      cardkit: { v1: {
        card: {
          create: vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } })),
          update: mutate,
          settings: mutate,
        },
        cardElement: { content: mutate },
      } },
    } as never;

    const beforeRestart = createOfficialDesktopOutboundSender(client, store);
    await beforeRestart.createReplyStream({
      chatId: "oc-1",
      turnId: "turn-restart",
      sourceMessageId: "om-request",
      idempotencyKey: "reply-restart",
    });
    await beforeRestart.updateStage?.({ chatId: "oc-1", turnId: "turn-restart", label: "正在处理" });
    await beforeRestart.updateStage?.({ chatId: "oc-1", turnId: "turn-restart", label: "正在执行" });
    const processingSequence = acceptedSequence;

    const afterRestart = createOfficialDesktopOutboundSender(client, store);
    const final = await afterRestart.createReplyStream({
      chatId: "oc-1",
      turnId: "turn-restart",
      sourceMessageId: "om-request",
      idempotencyKey: "reply-restart",
    });
    await final.append("Final reply");
    await expect(final.finish()).resolves.toBeUndefined();

    expect(processingSequence).toBeGreaterThan(0);
    expect(acceptedSequence).toBeGreaterThan(processingSequence);
    store.close();
  });

  it("posts a standalone interactive card when no source message exists", async () => {
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-standalone" } }));
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om-reply" } }));
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create: messageCreate, reply } } },
      cardkit: { v1: { card: { create: cardCreate, update: vi.fn(async () => ({ code: 0, data: {} })), settings: vi.fn(async () => ({ code: 0, data: {} })) }, cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) } } },
    } as never);

    const stream = await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-1", sourceMessageId: null, idempotencyKey: "reply-1" });
    await stream.append("Standalone reply");
    await stream.finish();

    expect(reply).not.toHaveBeenCalled();
    expect(messageCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        receive_id: "oc-1",
        msg_type: "interactive",
        content: JSON.stringify({ type: "card", data: { card_id: "card-1" } }),
        uuid: expect.stringMatching(/^[a-f0-9]{50}$/u),
      }),
      params: { receive_id_type: "chat_id" },
    }));
  });

  it("uses the same SDK UUID for concurrent/recovery sends of one durable request key", async () => {
    const create = vi.fn(async () => ({ code: 0, data: { message_id: "om-1" } }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create } } },
      cardkit: { v1: { card: {}, cardElement: {} } },
    } as never);
    const input = { chatId: "oc-1", turnId: "turn-1", text: "Fix Bluetooth", idempotencyKey: "desktop-request:thr-1:turn-1" };

    await Promise.all([sender.sendDesktopRequest(input), sender.sendDesktopRequest(input)]);

    const [first, second] = create.mock.calls.map((call) => call[0].data.uuid);
    expect(first).toMatch(/^[a-f0-9]{50}$/u);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ receive_id: "oc-1", msg_type: "text", content: JSON.stringify({ text: "Fix Bluetooth" }) }),
      params: { receive_id_type: "chat_id" },
    }));
  });

  it("persists a generic tool stage before a stream exists and applies only that label to the reply card", async () => {
    const store = SyncStore.open(":memory:");
    const create = vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } }));
    const update = vi.fn(async () => ({ code: 0, data: {} }));
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om-reply" } }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create: vi.fn(), reply } } },
      cardkit: { v1: { card: { create, update, settings: vi.fn(async () => ({ code: 0, data: {} })) }, cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) } } },
    } as never, store);

    await sender.updateStage?.({ chatId: "oc-1", turnId: "turn-1", label: "正在读取" });
    const stream = await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-1", sourceMessageId: "om-source", idempotencyKey: "reply-1" });
    await stream.finish();

    const cards = update.mock.calls.map((call) => JSON.parse(call[0].data.card.data));
    expect(JSON.stringify(cards)).toContain("正在读取");
    expect(JSON.stringify(cards)).not.toContain("tool output");
    expect(create).toHaveBeenCalledOnce();
    expect(store.findReplyCardDeliveries("turn-1")).toEqual([
      expect.objectContaining({ streamState: "completed" }),
    ]);
    store.close();
  });

  it("notifies the lifecycle only after the visible reply reaches a terminal state", async () => {
    // Break caught: the approval card never learns that the reply finished,
    // so its transient running label remains visible forever.
    const onReplyFinished = vi.fn(async () => undefined);
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: {
        create: vi.fn(),
        reply: vi.fn(async () => ({ code: 0, data: { message_id: "om-reply" } })),
      } } },
      cardkit: { v1: {
        card: {
          create: vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } })),
          update: vi.fn(async () => ({ code: 0, data: {} })),
          settings: vi.fn(async () => ({ code: 0, data: {} })),
        },
        cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) },
      } },
    } as never, undefined, undefined, {
      ensureTaskSettings: vi.fn(async () => undefined),
      onReplyFinished,
    } as never);

    const stream = await sender.createReplyStream({
      chatId: "oc-1",
      turnId: "turn-1",
      sourceMessageId: "om-source",
      idempotencyKey: "reply-1",
    });
    await stream.finish();

    expect(onReplyFinished).toHaveBeenCalledWith({
      chatId: "oc-1",
      turnId: "turn-1",
      state: "completed",
    });
  });

  it("recovers the persisted visible card after reply intent completion is interrupted", async () => {
    const store = SyncStore.open(":memory:");
    store.saveReplyCardDelivery({ turnId: "turn-1", chunkIndex: 0, cardId: "card-visible", messageId: "om-visible" });
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-orphan" } }));
    const cardUpdate = vi.fn(async () => ({ code: 0, data: {} }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create: vi.fn(), reply: vi.fn(async () => ({ code: 0, data: { message_id: "om-visible" } })) } } },
      cardkit: { v1: { card: { create: cardCreate, update: cardUpdate, settings: vi.fn(async () => ({ code: 0, data: {} })) }, cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) } } },
    } as never, store);

    const stream = await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-1", sourceMessageId: "om-source", idempotencyKey: "reply-1" });
    await stream.append("Recovered body");
    await stream.finish();

    expect(cardCreate).not.toHaveBeenCalled();
    expect(cardUpdate.mock.calls.some((call) => call[0].path.card_id === "card-visible")).toBe(true);
    store.close();
  });

  it("finishes the originally visible card when a process crashes after the remote reply but before local confirmation", async () => {
    const store = SyncStore.open(":memory:");
    // This is the durable point reached after card.create but before the
    // idempotent message.reply response could be written locally.
    store.reserveReplyCardDelivery({ turnId: "turn-crash", chunkIndex: 0, cardId: "card-original" });
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-orphan" } }));
    const cardUpdate = vi.fn(async () => ({ code: 0, data: {} }));
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om-original" } }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create: vi.fn(), reply } } },
      cardkit: { v1: { card: { create: cardCreate, update: cardUpdate, settings: vi.fn(async () => ({ code: 0, data: {} })) }, cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) } } },
    } as never, store);

    const stream = await sender.createReplyStream({ chatId: "oc-1", turnId: "turn-crash", sourceMessageId: "om-source", idempotencyKey: "reply-crash" });
    await stream.append("Recovered reply");
    await stream.finish();

    expect(cardCreate).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledOnce();
    expect(cardUpdate.mock.calls.some((call) => call[0].path.card_id === "card-original")).toBe(true);
    expect(store.findReplyCardDeliveries("turn-crash")).toEqual([{
      turnId: "turn-crash",
      chunkIndex: 0,
      cardId: "card-original",
      messageId: "om-original",
      streamState: "completed",
    }]);
    store.close();
  });
});
