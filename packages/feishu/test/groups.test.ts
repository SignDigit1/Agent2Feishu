import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FeishuGroups,
  FeishuApiError,
  FeishuApiResponseError,
  GroupCreationInProgressError,
  GroupCreationNeedsConfirmationError,
  createOfficialFeishuGroupApi,
  type FeishuGroupApi,
  type ThreadGroupSummary,
} from "../src/groups.js";

const stores: SyncStore[] = [];
const temporaryDirectories: string[] = [];

function openStore(path = ":memory:"): SyncStore {
  const store = SyncStore.open(path);
  stores.push(store);
  return store;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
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
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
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
      payload: {
        threadId: "thr-1",
        expectedName: "harness | 修复蓝牙",
        uuid: "021117f7430eaec889bd53cde8408211e6ce3df2e06a4c3b45",
      },
      createdAt: 1_000,
    });
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 61_001 });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationNeedsConfirmationError);

    expect(api.createChat).not.toHaveBeenCalled();
    expect(api.searchBotChats).not.toHaveBeenCalled();
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("needs_confirmation");
  });

  it("reconciles a recovered pending create with its persisted name instead of a newer summary", async () => {
    // Break caught: title drift causes timeout recovery to miss the group created with the original persisted request.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat:thr-1:initial",
      kind: "create-chat",
      payload: {
        threadId: "thr-1",
        expectedName: "harness | 修复蓝牙",
        uuid: "021117f7430eaec889bd53cde8408211e6ce3df2e06a4c3b45",
      },
      createdAt: 10_000,
    });
    const api = createApi();
    vi.mocked(api.searchBotChats).mockResolvedValueOnce([
      { chatId: "oc-original-name", name: "harness | 修复蓝牙" },
    ]);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 20_000 });

    await expect(groups.ensureChatForFirstReply({ ...thread, thread: "新的标题" })).resolves.toEqual({
      chatId: "oc-original-name",
    });

    expect(api.searchBotChats).toHaveBeenCalledWith({ exactName: "harness | 修复蓝牙" });
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("harness | 修复蓝牙");
  });

  it("binds a completed recovered create with its persisted name", async () => {
    // Break caught: a crash after remote create but before bind labels the recovered mapping with a title the chat never had.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat:thr-1:initial",
      kind: "create-chat",
      payload: {
        threadId: "thr-1",
        expectedName: "harness | 修复蓝牙",
        uuid: "021117f7430eaec889bd53cde8408211e6ce3df2e06a4c3b45",
      },
      createdAt: 10_000,
    });
    store.completeOutboundIntent("create-chat:thr-1:initial", { chatId: "oc-completed" }, 11_000);
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 20_000 });

    await expect(groups.ensureChatForFirstReply({ ...thread, thread: "新的标题" })).resolves.toEqual({
      chatId: "oc-completed",
    });
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("harness | 修复蓝牙");
  });

  it("refuses to guess when a recovered create intent payload is malformed", async () => {
    // Break caught: malformed persisted state silently falls back to a current summary and binds an unrelated chat.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat:thr-1:initial",
      kind: "create-chat",
      payload: { expectedName: 42 },
      createdAt: 10_000,
    });
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 20_000 });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationNeedsConfirmationError);
    expect(api.searchBotChats).not.toHaveBeenCalled();
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("needs_confirmation");
  });

  it("keeps a fresh cross-process create pending under its persisted lease", async () => {
    // Break caught: a second bridge searches and marks needs_confirmation while the first bridge is still creating.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-group-lease-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const firstStore = openStore(path);
    const secondStore = openStore(path);
    const create = deferred<{ chatId: string }>();
    const firstApi = createApi();
    vi.mocked(firstApi.createChat).mockReturnValueOnce(create.promise);
    const secondApi = createApi();
    const first = new FeishuGroups({ store: firstStore, api: firstApi, ownerOpenId: "ou-owner", now: () => 30_000 });
    const second = new FeishuGroups({ store: secondStore, api: secondApi, ownerOpenId: "ou-owner", now: () => 30_001 });

    const creating = first.ensureChatForFirstReply(thread);
    await expect(second.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationInProgressError);

    expect(secondApi.createChat).not.toHaveBeenCalled();
    expect(secondApi.searchBotChats).not.toHaveBeenCalled();
    expect(secondStore.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("pending");
    create.resolve({ chatId: "oc-created-once" });
    await expect(creating).resolves.toEqual({ chatId: "oc-created-once" });
    await expect(second.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created-once" });
  });

  it("prevents a stale create owner from completing after its lease transfers", async () => {
    // Break caught: a timed-out process binds its late create result after another process owns reconciliation.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-group-stale-owner-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const firstStore = openStore(path);
    const secondStore = openStore(path);
    let now = 10_000;
    const create = deferred<{ chatId: string }>();
    const search = deferred<Array<{ chatId: string; name: string }>>();
    const firstApi = createApi();
    vi.mocked(firstApi.createChat).mockReturnValueOnce(create.promise);
    const secondApi = createApi();
    vi.mocked(secondApi.searchBotChats).mockReturnValueOnce(search.promise);
    const first = new FeishuGroups({ store: firstStore, api: firstApi, ownerOpenId: "ou-owner", now: () => now });
    const second = new FeishuGroups({ store: secondStore, api: secondApi, ownerOpenId: "ou-owner", now: () => now });

    const staleAttempt = first.ensureChatForFirstReply(thread);
    now += 15_001;
    const reconciliation = second.ensureChatForFirstReply(thread);
    create.resolve({ chatId: "oc-late" });

    await expect(staleAttempt).rejects.toBeInstanceOf(GroupCreationInProgressError);
    expect(firstStore.findThreadChatMapping("thr-1")).toBeNull();
    search.resolve([{ chatId: "oc-late", name: "harness | 修复蓝牙" }]);
    await expect(reconciliation).resolves.toEqual({ chatId: "oc-late" });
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

  it("cancels an async rename after bot-leave before update starts", async () => {
    // Break caught: deleting the rename registration before getChat lets a frozen mapping issue a late update.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const read = deferred<{ name: string }>();
    vi.mocked(api.getChat).mockReturnValueOnce(read.promise);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);

    const rename = groups.reconcileChatName({ ...thread, thread: "冻结后不能更新" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.getChat).toHaveBeenCalledOnce();
    expect(groups.freezeChatMapping("oc-created")).toBe(true);
    read.resolve({ name: "harness | 修复蓝牙" });

    await expect(rename).resolves.toBe("frozen");
    expect(api.updateChat).not.toHaveBeenCalled();
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("frozen");
  });

  it("serializes async renames so the newest desired name wins", async () => {
    // Break caught: an older slow update completes after a newer update and overwrites the final remote/local name.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    vi.mocked(api.getChat).mockResolvedValue({ name: "remote-old" });
    const firstUpdate = deferred<void>();
    const applied: string[] = [];
    vi.mocked(api.updateChat)
      .mockImplementationOnce(async ({ name }) => {
        await firstUpdate.promise;
        applied.push(name);
      })
      .mockImplementationOnce(async ({ name }) => {
        applied.push(name);
      });
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);

    const stale = groups.reconcileChatName({ ...thread, thread: "旧目标" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.updateChat).toHaveBeenCalledTimes(1);
    const newest = groups.reconcileChatName({ ...thread, thread: "最终目标" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.updateChat).toHaveBeenCalledTimes(1);
    firstUpdate.resolve();
    await vi.runAllTimersAsync();

    await expect(stale).resolves.toBe("updated");
    await expect(newest).resolves.toBe("updated");
    expect(applied).toEqual(["harness | 旧目标", "harness | 最终目标"]);
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("harness | 最终目标");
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

  it("freezes an inactive bot-left mapping terminally instead of creating a replacement", async () => {
    // Break caught: a bot-leave event racing deletion leaves the mapping inactive and eligible for automatic recreation.
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    store.markChatMappingState("oc-created", "inactive");

    expect(groups.freezeChatMapping("oc-created")).toBe(true);
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("frozen");
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });
    expect(api.createChat).toHaveBeenCalledOnce();
  });
});

describe("official Feishu group API", () => {
  it("maps the narrow lifecycle API to the node SDK chat payloads", async () => {
    // Break caught: putting UUID in the body, inviting the calling bot, or using a non-private/non-chat group mode.
    const create = vi.fn(async () => ({ code: 0, msg: "success", data: { chat_id: "oc-sdk" } }));
    const search = vi.fn(async () => ({
      code: 0,
      msg: "success",
      data: { items: [{ chat_id: "oc-sdk", name: "harness | 修复蓝牙" }], has_more: false },
    }));
    const get = vi.fn(async () => ({ code: 0, msg: "success", data: { name: "old" } }));
    const update = vi.fn(async () => ({ code: 0, msg: "success", data: {} }));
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

  it("follows every search page before returning candidates", async () => {
    // Break caught: deciding uniqueness from page one when another exact match exists on a later page.
    const search = vi
      .fn()
      .mockResolvedValueOnce({
        code: 0,
        msg: "success",
        data: {
          items: [{ chat_id: "oc-page-1", name: "same" }],
          has_more: true,
          page_token: "next-1",
        },
      })
      .mockResolvedValueOnce({
        code: 0,
        msg: "success",
        data: { items: [{ chat_id: "oc-page-2", name: "same" }], has_more: false },
      });
    const api = createOfficialFeishuGroupApi({
      im: { chat: { create: vi.fn(), search, get: vi.fn(), update: vi.fn() } },
    } as never);

    await expect(api.searchBotChats({ exactName: "same" })).resolves.toEqual([
      { chatId: "oc-page-1", name: "same" },
      { chatId: "oc-page-2", name: "same" },
    ]);
    expect(search).toHaveBeenNthCalledWith(2, {
      params: { query: "same", page_size: 100, user_id_type: "open_id", page_token: "next-1" },
    });
  });

  it("stops malformed search pagination at the safety page cap", async () => {
    // Break caught: a buggy repeated has_more stream loops forever and exhausts Feishu quota.
    let page = 0;
    const search = vi.fn(async () => {
      page += 1;
      return {
        code: 0,
        msg: "success",
        data: { items: [], has_more: true, page_token: `next-${page}` },
      };
    });
    const api = createOfficialFeishuGroupApi({
      im: { chat: { create: vi.fn(), search, get: vi.fn(), update: vi.fn() } },
    } as never);

    await expect(api.searchBotChats({ exactName: "same" })).rejects.toBeInstanceOf(FeishuApiResponseError);
    expect(search).toHaveBeenCalledTimes(20);
  });

  it("throws typed errors for nonzero Feishu business responses", async () => {
    // Break caught: treating an HTTP-200 Feishu business failure as a successful external mutation.
    const api = createOfficialFeishuGroupApi({
      im: {
        chat: {
          create: vi.fn(async () => ({ code: 99991400, msg: "rate limited" })),
          search: vi.fn(),
          get: vi.fn(),
          update: vi.fn(),
        },
      },
    } as never);

    await expect(api.createChat({ name: "x", memberOpenIds: ["ou-owner"], uuid: "u" })).rejects.toMatchObject({
      name: "FeishuApiError",
      code: 99991400,
      operation: "im.chat.create",
    });
    await expect(api.createChat({ name: "x", memberOpenIds: ["ou-owner"], uuid: "u" })).rejects.toBeInstanceOf(
      FeishuApiError,
    );
  });

  it("rejects malformed success payloads instead of fabricating chat data", async () => {
    // Break caught: a missing create chat_id or malformed search item becomes an empty-but-successful result.
    const createApiWrapper = createOfficialFeishuGroupApi({
      im: {
        chat: {
          create: vi.fn(async () => ({ code: 0, msg: "success", data: {} })),
          search: vi.fn(),
          get: vi.fn(),
          update: vi.fn(),
        },
      },
    } as never);
    const searchApiWrapper = createOfficialFeishuGroupApi({
      im: {
        chat: {
          create: vi.fn(),
          search: vi.fn(async () => ({ code: 0, msg: "success", data: { items: [{}], has_more: false } })),
          get: vi.fn(),
          update: vi.fn(),
        },
      },
    } as never);

    await expect(
      createApiWrapper.createChat({ name: "x", memberOpenIds: ["ou-owner"], uuid: "u" }),
    ).rejects.toBeInstanceOf(FeishuApiResponseError);
    await expect(searchApiWrapper.searchBotChats({ exactName: "x" })).rejects.toBeInstanceOf(
      FeishuApiResponseError,
    );
  });

  it("requires an explicit successful business code from get and update", async () => {
    // Break caught: malformed update/get responses are silently treated as successful name reconciliation.
    const api = createOfficialFeishuGroupApi({
      im: {
        chat: {
          create: vi.fn(),
          search: vi.fn(),
          get: vi.fn(async () => ({ data: { name: "x" } })),
          update: vi.fn(async () => ({ msg: "missing code" })),
        },
      },
    } as never);

    await expect(api.getChat({ chatId: "oc" })).rejects.toBeInstanceOf(FeishuApiResponseError);
    await expect(api.updateChat({ chatId: "oc", name: "x" })).rejects.toBeInstanceOf(FeishuApiResponseError);
  });

  it("maps a Feishu chat-not-found business code to an inactive mapping", async () => {
    // Break caught: HTTP-200 code 230001 escapes not-found handling and leaves a dead mapping active.
    vi.useFakeTimers();
    const store = openStore();
    store.bindThreadChat({
      threadId: "thr-1",
      chatId: "oc-missing",
      projectKey: "project-1",
      expectedName: "old",
    });
    const api = createOfficialFeishuGroupApi({
      im: {
        chat: {
          create: vi.fn(),
          search: vi.fn(),
          get: vi.fn(async () => ({ code: 0, msg: "success", data: { name: "old" } })),
          update: vi.fn(async () => ({ code: 230001, msg: "chat not found" })),
        },
      },
    } as never);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });

    const reconcile = groups.reconcileChatName(thread);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(reconcile).resolves.toBe("inactive");
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("inactive");
  });
});

describe("package exports", () => {
  it("exports the groups lifecycle entrypoint", async () => {
    // Break caught: downstream packages cannot import the implemented public groups contract.
    const exported = await import("@codex-feishu/feishu/groups");
    expect(exported.FeishuGroups).toBe(FeishuGroups);
  });
});
