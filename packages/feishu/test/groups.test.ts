import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FeishuGroups,
  GroupCreationNeedsConfirmationError,
  createOfficialFeishuGroupApi,
  type FeishuGroupApi,
  type ThreadGroupSummary,
} from "../src/groups.js";

const stores: SyncStore[] = [];

function openStore(): SyncStore {
  const store = SyncStore.open(":memory:");
  stores.push(store);
  return store;
}

const thread: ThreadGroupSummary = {
  threadId: "thr-1",
  projectKey: "project-1",
  project: "harness",
  thread: "修复蓝牙",
  archived: false,
};

function createApi(): FeishuGroupApi & { sendMessage: ReturnType<typeof vi.fn> } {
  return {
    createChat: vi.fn(async () => ({ chatId: "oc-created" })),
    searchBotChats: vi.fn(async () => []),
    getChat: vi.fn(async () => ({ name: "harness | 修复蓝牙" })),
    updateChat: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => undefined),
  };
}

afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
});

describe("FeishuGroups", () => {
  it("creates one private chat for the first reply and reuses its durable mapping", async () => {
    // Break caught: a retried Stop creates another group, invites the bot explicitly, or changes the stable UUID.
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 10_000 });

    const first = await groups.ensureChatForFirstReply(thread);
    const retry = await groups.ensureChatForFirstReply(thread);

    expect(first).toEqual({ chatId: "oc-created" });
    expect(retry).toEqual(first);
    expect(api.createChat).toHaveBeenCalledOnce();
    expect(api.createChat).toHaveBeenCalledWith({
      name: "harness | 修复蓝牙",
      memberOpenIds: ["ou-owner"],
      uuid: "021117f7430eaec889bd53cde8408211e6ce3df2e06a4c3b45",
    });
    expect(store.findThreadChatMapping("thr-1")).toEqual({
      threadId: "thr-1",
      chatId: "oc-created",
      projectKey: "project-1",
      expectedName: "harness | 修复蓝牙",
      state: "active",
    });
  });

  it("reconciles a fresh ambiguous timeout to one exact bot-visible chat", async () => {
    // Break caught: blindly retrying an ambiguous create or adopting a similarly named/unrelated visible group.
    const store = openStore();
    const api = createApi();
    vi.mocked(api.createChat).mockRejectedValueOnce(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    vi.mocked(api.searchBotChats).mockResolvedValueOnce([
      { chatId: "oc-wrong", name: "harness | 修复蓝牙 2" },
      { chatId: "oc-reconciled", name: "harness | 修复蓝牙" },
    ]);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 20_000 });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-reconciled" });
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-reconciled" });

    expect(api.createChat).toHaveBeenCalledOnce();
    expect(api.searchBotChats).toHaveBeenCalledWith({ exactName: "harness | 修复蓝牙" });
  });

  it("marks an ambiguous create as needs_confirmation instead of guessing or retrying", async () => {
    // Break caught: picking one of multiple exact matches or automatically issuing another create after uncertainty.
    const store = openStore();
    const api = createApi();
    vi.mocked(api.createChat).mockRejectedValueOnce(Object.assign(new Error("socket reset"), { code: "ECONNRESET" }));
    vi.mocked(api.searchBotChats).mockResolvedValueOnce([
      { chatId: "oc-one", name: "harness | 修复蓝牙" },
      { chatId: "oc-two", name: "harness | 修复蓝牙" },
    ]);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 30_000 });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationNeedsConfirmationError);
    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationNeedsConfirmationError);

    expect(api.createChat).toHaveBeenCalledOnce();
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("needs_confirmation");
  });

  it("does not reconcile an old pending create outside the local creation window", async () => {
    // Break caught: adopting a same-named historical group when recovering an old pending local intent.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat:thr-1:initial",
      kind: "create-chat",
      payload: { expectedName: "harness | 修复蓝牙" },
      createdAt: 1_000,
    });
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 61_001 });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationNeedsConfirmationError);

    expect(api.createChat).not.toHaveBeenCalled();
    expect(api.searchBotChats).not.toHaveBeenCalled();
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("needs_confirmation");
  });

  it("debounces title and archive changes, then silently applies only the latest expected name", async () => {
    // Break caught: update storms, applying an obsolete title, or emitting an archive notification/card.
    vi.useFakeTimers();
    vi.setSystemTime(40_000);
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);

    const obsolete = groups.reconcileChatName({ ...thread, thread: "旧标题" });
    const archived = groups.reconcileChatName({ ...thread, archived: true });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(api.updateChat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(obsolete).resolves.toBe("updated");
    await expect(archived).resolves.toBe("updated");
    expect(api.updateChat).toHaveBeenCalledOnce();
    expect(api.updateChat).toHaveBeenCalledWith({
      chatId: "oc-created",
      name: "[已归档] harness | 修复蓝牙",
    });
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("[已归档] harness | 修复蓝牙");
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("freezes a bot-leave mapping and cancels pending name retries", async () => {
    // Break caught: a removed bot repeatedly updates or recreates the chat instead of requiring local intervention.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    const pendingRename = groups.reconcileChatName({ ...thread, thread: "新标题" });

    expect(groups.freezeChatMapping("oc-created")).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(pendingRename).resolves.toBe("frozen");
    expect(api.updateChat).not.toHaveBeenCalled();
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("frozen");
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });
    expect(api.createChat).toHaveBeenCalledOnce();
  });

  it("marks a deleted chat inactive so a later final reply creates a replacement", async () => {
    // Break caught: retrying a missing chat forever or treating its inactive mapping as a valid destination.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    vi.mocked(api.getChat).mockRejectedValueOnce(Object.assign(new Error("not found"), { status: 404 }));

    const reconcile = groups.reconcileChatName(thread);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(reconcile).resolves.toBe("inactive");
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("inactive");

    vi.mocked(api.createChat).mockResolvedValueOnce({ chatId: "oc-replacement" });
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-replacement" });
    expect(api.createChat).toHaveBeenCalledTimes(2);
    expect(store.findThreadChatMapping("thr-1")?.chatId).toBe("oc-replacement");
  });
});

describe("official Feishu group API", () => {
  it("maps the narrow lifecycle API to the node SDK chat payloads", async () => {
    // Break caught: putting UUID in the body, inviting the calling bot, or using a non-private/non-chat group mode.
    const create = vi.fn(async () => ({ data: { chat_id: "oc-sdk" } }));
    const search = vi.fn(async () => ({
      data: { items: [{ chat_id: "oc-sdk", name: "harness | 修复蓝牙" }] },
    }));
    const get = vi.fn(async () => ({ data: { name: "old" } }));
    const update = vi.fn(async () => ({ data: {} }));
    const api = createOfficialFeishuGroupApi({ im: { chat: { create, search, get, update } } } as never);

    await expect(
      api.createChat({ name: "harness | 修复蓝牙", memberOpenIds: ["ou-owner"], uuid: "uuid-1" }),
    ).resolves.toEqual({ chatId: "oc-sdk" });
    await api.searchBotChats({ exactName: "harness | 修复蓝牙" });
    await api.getChat({ chatId: "oc-sdk" });
    await api.updateChat({ chatId: "oc-sdk", name: "new" });

    expect(create).toHaveBeenCalledWith({
      data: {
        name: "harness | 修复蓝牙",
        user_id_list: ["ou-owner"],
        chat_mode: "group",
        chat_type: "private",
        group_message_type: "chat",
      },
      params: { user_id_type: "open_id", uuid: "uuid-1" },
    });
    expect(search).toHaveBeenCalledWith({
      params: { query: "harness | 修复蓝牙", page_size: 100, user_id_type: "open_id" },
    });
    expect(update).toHaveBeenCalledWith({ path: { chat_id: "oc-sdk" }, data: { name: "new" } });
  });
});
