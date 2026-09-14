import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ChatMutationRecoveryError,
  FeishuGroups,
  FeishuApiError,
  FeishuApiResponseError,
  GroupCreationInProgressError,
  GroupCreationNeedsConfirmationError,
  createOfficialFeishuGroupApi,
  type FeishuGroupTimers,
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

class ControlledIntervalTimers implements FeishuGroupTimers {
  readonly #callbacks = new Map<number, () => void>();
  #nextId = 1;

  setInterval(callback: () => void): ReturnType<typeof setInterval> {
    const id = this.#nextId++;
    this.#callbacks.set(id, callback);
    return id as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(handle: ReturnType<typeof setInterval>): void {
    this.#callbacks.delete(handle as unknown as number);
  }

  tick(): void {
    for (const callback of this.#callbacks.values()) callback();
  }

  get size(): number {
    return this.#callbacks.size;
  }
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
    getChat: vi.fn(async () => ({ name: "修复蓝牙", description: "" })),
    updateChat: vi.fn(async () => undefined),
    updateChatDescription: vi.fn(async () => undefined),
    uploadChatAvatar: vi.fn(async () => ({ imageKey: "img-harness" })),
    updateChatAvatar: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => undefined),
  };
}

afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("FeishuGroups", () => {
  it("uses a deterministic project avatar while keeping the project out of the task chat name", async () => {
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 10_000 });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });

    expect(api.createChat).toHaveBeenCalledWith(expect.objectContaining({
      name: "修复蓝牙",
      description: "项目：harness",
    }));
    expect(api.uploadChatAvatar).toHaveBeenCalledWith({ image: expect.any(Buffer) });
    const image = vi.mocked(api.uploadChatAvatar).mock.calls[0]![0].image;
    expect(image.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(api.updateChatAvatar).toHaveBeenCalledWith({ chatId: "oc-created", imageKey: "img-harness" });
    expect(store.findChatProjectAvatar("oc-created")).toEqual({
      chatId: "oc-created",
      projectKey: "project-name-v1:project:harness",
      imageKey: "img-harness",
    });
  });

  it("uses the neutral avatar for an unassociated task", async () => {
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });

    await groups.ensureChatForFirstReply({ ...thread, project: null });

    expect(api.uploadChatAvatar).toHaveBeenCalledOnce();
    expect(store.findChatProjectAvatar("oc-created")?.projectKey).toBe("project-name-v1:unassociated");
  });

  it("reuses a locally known project avatar for another task in the same project", async () => {
    const store = openStore();
    store.setProjectGroupAvatar({ projectKey: "project-name-v1:project:harness", imageKey: "img-known" });
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });

    await groups.ensureChatForFirstReply(thread);

    expect(api.uploadChatAvatar).not.toHaveBeenCalled();
    expect(api.updateChatAvatar).toHaveBeenCalledWith({ chatId: "oc-created", imageKey: "img-known" });
    expect(store.findChatProjectAvatar("oc-created")).toEqual({
      chatId: "oc-created",
      projectKey: "project-name-v1:project:harness",
      imageKey: "img-known",
    });
  });

  it("uses the complete project name when identifying an avatar", async () => {
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });

    await groups.ensureChatForFirstReply({ ...thread, project: "very-long-project-name-that-exceeds-feishu" });

    expect(store.findChatProjectAvatar("oc-created")?.projectKey).toBe(
      "project-name-v1:project:very-long-project-name-that-exceeds-feishu",
    );
  });

  it("puts the full project name in the group description while preserving other text", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: thread.threadId, chatId: "oc-created", projectKey: thread.projectKey });
    const api = createApi();
    vi.mocked(api.getChat).mockResolvedValue({ name: "修复蓝牙", description: "已有说明\n项目：旧项目" });
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });

    await groups.reconcileProjectAppearance({ ...thread, project: "very-long-project-name-that-exceeds-feishu" });

    expect(api.updateChatDescription).toHaveBeenCalledWith({
      chatId: "oc-created",
      description: "项目：very-long-project-name-that-exceeds-feishu\n已有说明",
    });

    await groups.reconcileProjectAppearance({ ...thread, project: "very-long-project-name-that-exceeds-feishu" });
    expect(api.getChat).toHaveBeenCalledOnce();
    expect(api.updateChatDescription).toHaveBeenCalledOnce();
  });

  it("falls back to the authorized user when the app cannot update a group description", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: thread.threadId, chatId: "oc-created", projectKey: thread.projectKey });
    const api = createApi();
    vi.mocked(api.updateChatDescription).mockRejectedValue(new Error("app rejected"));
    const updateChatDescriptionAsUser = vi.fn(async () => undefined);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", updateChatDescriptionAsUser });

    await groups.reconcileProjectAppearance(thread);

    expect(updateChatDescriptionAsUser).toHaveBeenCalledWith("oc-created", "项目：harness");
  });

  it("backs off repeated rejected group description updates for the same project", async () => {
    let now = 10_000;
    const store = openStore();
    store.bindThreadChat({ threadId: thread.threadId, chatId: "oc-created", projectKey: thread.projectKey });
    const api = createApi();
    vi.mocked(api.updateChatDescription).mockRejectedValue(new Error("app rejected"));
    const updateChatDescriptionAsUser = vi.fn(async () => { throw new Error("user rejected"); });
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      updateChatDescriptionAsUser,
      now: () => now,
      warn: vi.fn(),
    });

    await groups.reconcileProjectAppearance(thread);
    now += 60_000;
    await groups.reconcileProjectAppearance(thread);

    expect(api.updateChatDescription).toHaveBeenCalledOnce();
    expect(updateChatDescriptionAsUser).toHaveBeenCalledOnce();
    expect(api.getChat).toHaveBeenCalledOnce();
  });

  it("replaces the group avatar when a task moves to another project", async () => {
    const store = openStore();
    const api = createApi();
    vi.mocked(api.uploadChatAvatar)
      .mockResolvedValueOnce({ imageKey: "img-harness" })
      .mockResolvedValueOnce({ imageKey: "img-voiceapp" });
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });

    await groups.ensureChatForFirstReply(thread);
    await groups.ensureChatForFirstReply({ ...thread, project: "VoiceApp" });

    expect(api.updateChatAvatar).toHaveBeenLastCalledWith({ chatId: "oc-created", imageKey: "img-voiceapp" });
    expect(store.findChatProjectAvatar("oc-created")).toEqual({
      chatId: "oc-created",
      projectKey: "project-name-v1:project:VoiceApp",
      imageKey: "img-voiceapp",
    });
  });

  it("does not block message delivery when updating the project avatar fails", async () => {
    const store = openStore();
    const api = createApi();
    const warn = vi.fn();
    vi.mocked(api.updateChatAvatar).mockRejectedValue(new Error("permission denied"));
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", warn });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("permission denied"));
    expect(store.findChatProjectAvatar("oc-created")).toBeNull();
    expect(store.findProjectGroupAvatar("project-name-v1:project:harness")).toEqual({
      projectKey: "project-name-v1:project:harness",
      imageKey: "img-harness",
    });
  });

  it("mutes a newly created task chat before returning it", async () => {
    const store = openStore();
    const api = createApi();
    const muteChat = vi.fn(async () => undefined);
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      now: () => 10_000,
      muteChat,
    });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });

    expect(muteChat).toHaveBeenCalledOnce();
    expect(muteChat).toHaveBeenCalledWith("oc-created");
  });

  it("does not block a reply when muting fails and retries on the next reply", async () => {
    const store = openStore();
    const api = createApi();
    const warning = vi.fn();
    const muteChat = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("user token unavailable"))
      .mockResolvedValueOnce(undefined);
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      now: () => 10_000,
      muteChat,
      warn: warning,
    });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });

    expect(muteChat).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledOnce();
  });

  it("does not override a user's mute choice for a chat created before this process", async () => {
    const store = openStore();
    store.bindThreadChat({
      threadId: thread.threadId,
      chatId: "oc-existing",
      projectKey: thread.projectKey,
      cwd: thread.projectKey,
      expectedName: "修复蓝牙",
    });
    const muteChat = vi.fn(async () => undefined);
    const groups = new FeishuGroups({ store, api: createApi(), ownerOpenId: "ou-owner", muteChat });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-existing" });

    expect(muteChat).not.toHaveBeenCalled();
  });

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
      name: "修复蓝牙",
      description: "项目：harness",
      memberOpenIds: ["ou-owner"],
      uuid: "021117f7430eaec889bd53cde8408211e6ce3df2e06a4c3b45",
    });
    expect(store.findThreadChatMapping("thr-1")).toEqual({
      threadId: "thr-1",
      chatId: "oc-created",
      projectKey: "project-1",
      cwd: "project-1",
      expectedName: "修复蓝牙",
      state: "active",
    });
  });

  it("reconciles a fresh ambiguous timeout to one exact bot-visible chat", async () => {
    // Break caught: blindly retrying an ambiguous create or adopting a similarly named/unrelated visible group.
    const store = openStore();
    const api = createApi();
    vi.mocked(api.createChat).mockRejectedValueOnce(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    vi.mocked(api.searchBotChats).mockResolvedValueOnce([
      { chatId: "oc-wrong", name: "修复蓝牙 2" },
      { chatId: "oc-reconciled", name: "修复蓝牙" },
    ]);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 20_000 });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-reconciled" });
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-reconciled" });

    expect(api.createChat).toHaveBeenCalledOnce();
    expect(api.searchBotChats).toHaveBeenCalledWith({ exactName: "修复蓝牙" });
  });

  it("keeps ambiguous create recovery pollable until the visibility window expires", async () => {
    // Break caught: picking one of multiple exact matches or automatically issuing another create after uncertainty.
    const store = openStore();
    const api = createApi();
    vi.mocked(api.createChat).mockRejectedValueOnce(Object.assign(new Error("socket reset"), { code: "ECONNRESET" }));
    vi.mocked(api.searchBotChats).mockResolvedValueOnce([
      { chatId: "oc-one", name: "修复蓝牙" },
      { chatId: "oc-two", name: "修复蓝牙" },
    ]);
    let now = 30_000;
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => now });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationInProgressError);
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("pending");
    now += 60_001;
    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationNeedsConfirmationError);

    expect(api.createChat).toHaveBeenCalledOnce();
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("needs_confirmation");
  });

  it("classifies Axios timeout and no-response network failures as ambiguous", async () => {
    // Break caught: Axios ECONNABORTED/no-response is reset as definitive and issues a duplicate create on retry.
    for (const ambiguous of [
      Object.assign(new Error("timeout"), { code: "ECONNABORTED", isAxiosError: true, request: {} }),
      Object.assign(new Error("network"), { isAxiosError: true, request: {}, response: undefined }),
    ]) {
      const store = openStore();
      const api = createApi();
      vi.mocked(api.createChat).mockRejectedValueOnce(ambiguous);
      vi.mocked(api.searchBotChats).mockResolvedValueOnce([{ chatId: "oc-recovered", name: "修复蓝牙" }]);
      const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 10_000 });

      await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-recovered" });
      expect(api.createChat).toHaveBeenCalledOnce();
      expect(api.searchBotChats).toHaveBeenCalledOnce();
    }
  });

  it("retains a recoverable intent when remote create succeeds but local finalization fails", async () => {
    // Break caught: local SQLite/bind failure after remote mutation deletes the intent and causes a duplicate create.
    const store = openStore();
    const api = createApi();
    const finalize = vi.spyOn(store, "finalizeChatCreationResult").mockImplementationOnce(() => {
      throw new Error("sqlite unavailable");
    });
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 10_000 });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toThrow("sqlite unavailable");
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("pending");
    finalize.mockRestore();
    vi.mocked(api.searchBotChats).mockResolvedValueOnce([{ chatId: "oc-created", name: "修复蓝牙" }]);
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });
    expect(api.createChat).toHaveBeenCalledOnce();
  });

  it("does not reconcile an old pending create outside the local creation window", async () => {
    // Break caught: adopting a same-named historical group when recovering an old pending local intent.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat:thr-1:initial",
      kind: "create-chat",
      payload: {
        threadId: "thr-1",
        expectedName: "修复蓝牙",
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
        expectedName: "修复蓝牙",
        uuid: "021117f7430eaec889bd53cde8408211e6ce3df2e06a4c3b45",
      },
      createdAt: 10_000,
    });
    const api = createApi();
    vi.mocked(api.searchBotChats).mockResolvedValueOnce([
      { chatId: "oc-original-name", name: "修复蓝牙" },
    ]);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 20_000 });

    await expect(groups.ensureChatForFirstReply({ ...thread, thread: "新的标题" })).resolves.toEqual({
      chatId: "oc-original-name",
    });

    expect(api.searchBotChats).toHaveBeenCalledWith({ exactName: "修复蓝牙" });
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("修复蓝牙");
  });

  it("binds a completed recovered create with its persisted name", async () => {
    // Break caught: a crash after remote create but before bind labels the recovered mapping with a title the chat never had.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat:thr-1:initial",
      kind: "create-chat",
      payload: {
        threadId: "thr-1",
        expectedName: "修复蓝牙",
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
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("修复蓝牙");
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

  it("heartbeats a live create beyond the lease and reconciliation windows", async () => {
    // Break caught: a long SDK request lets a contender steal its lease and mark the live attempt needs_confirmation.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-group-heartbeat-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const firstStore = openStore(path);
    const secondStore = openStore(path);
    let now = 10_000;
    const create = deferred<{ chatId: string }>();
    const firstApi = createApi();
    vi.mocked(firstApi.createChat).mockReturnValueOnce(create.promise);
    const secondApi = createApi();
    const timers = new ControlledIntervalTimers();
    const first = new FeishuGroups({
      store: firstStore,
      api: firstApi,
      ownerOpenId: "ou-owner",
      now: () => now,
      timers,
    });
    const second = new FeishuGroups({ store: secondStore, api: secondApi, ownerOpenId: "ou-owner", now: () => now });

    const creating = first.ensureChatForFirstReply(thread);
    now += 70_000;
    timers.tick();
    await expect(second.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(GroupCreationInProgressError);

    expect(secondApi.searchBotChats).not.toHaveBeenCalled();
    expect(secondStore.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("pending");
    create.resolve({ chatId: "oc-slow-created" });
    await expect(creating).resolves.toEqual({ chatId: "oc-slow-created" });
    expect(timers.size).toBe(0);
  });

  it("contains heartbeat errors and safely adopts a late deterministic create result after takeover", async () => {
    // Break caught: heartbeat exceptions escape the timer, or a late success becomes orphaned after ownership transfer.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-group-lost-heartbeat-"));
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
    const timers = new ControlledIntervalTimers();
    const first = new FeishuGroups({
      store: firstStore,
      api: firstApi,
      ownerOpenId: "ou-owner",
      now: () => now,
      timers,
    });
    const second = new FeishuGroups({ store: secondStore, api: secondApi, ownerOpenId: "ou-owner", now: () => now });
    const renew = vi.spyOn(firstStore, "renewOutboundIntentAttempt").mockImplementationOnce(() => {
      throw new Error("database busy");
    });

    const late = first.ensureChatForFirstReply(thread);
    expect(() => timers.tick()).not.toThrow();
    now += 15_001;
    const recovery = second.ensureChatForFirstReply(thread);
    create.resolve({ chatId: "oc-late-safe" });

    await expect(late).resolves.toEqual({ chatId: "oc-late-safe" });
    expect(firstStore.findThreadChatMapping("thr-1")?.chatId).toBe("oc-late-safe");
    search.resolve([]);
    await expect(recovery).resolves.toEqual({ chatId: "oc-late-safe" });
    expect(secondStore.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("completed");
    renew.mockRestore();
  });

  it("retries create after a definitive Feishu failure without searching", async () => {
    // Break caught: a business/validation error leaves pending uncertainty and blocks the deterministic retry forever.
    const store = openStore();
    const api = createApi();
    vi.mocked(api.createChat)
      .mockRejectedValueOnce(new FeishuApiError("im.chat.create", 230003, "invalid owner"))
      .mockResolvedValueOnce({ chatId: "oc-retried" });
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner", now: () => 10_000 });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(FeishuApiError);
    expect(store.findOutboundIntent("create-chat:thr-1:initial")).toBeNull();
    expect(api.searchBotChats).not.toHaveBeenCalled();
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-retried" });
    expect(api.createChat).toHaveBeenCalledTimes(2);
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

    await expect(staleAttempt).resolves.toEqual({ chatId: "oc-late" });
    expect(firstStore.findThreadChatMapping("thr-1")?.chatId).toBe("oc-late");
    search.resolve([{ chatId: "oc-late", name: "修复蓝牙" }]);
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
      name: "[已归档] 修复蓝牙",
    });
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("[已归档] 修复蓝牙");
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("does not rename a long title again when Feishu already stores its canonical truncated name", async () => {
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    const longThread = {
      ...thread,
      thread: "给VoiceApp/tool/debug_run运行脚本添加自动初始化audio_component的逻辑，如果能够正常工作就继续完成后续任务",
      archived: true,
    };
    const canonicalName = "[已归档] 给VoiceApp/tool/debug_run运行脚本添加自动初始化audio_component的逻辑，如...";
    vi.mocked(api.getChat).mockResolvedValue({ name: canonicalName, description: "项目：harness" });
    await groups.ensureChatForFirstReply(longThread);

    const reconcile = groups.reconcileChatName(longThread);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(reconcile).resolves.toBe("unchanged");
    expect(api.updateChat).not.toHaveBeenCalled();
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe(canonicalName);
  });

  it("freezes a bot-leave mapping and cancels pending name retries", async () => {
    // Break caught: a removed bot repeatedly updates or recreates the chat instead of requiring local intervention.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    const pendingRename = groups.reconcileChatName({ ...thread, thread: "新标题" });

    expect(await groups.freezeChatMapping("oc-created")).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(pendingRename).resolves.toBe("frozen");
    expect(api.updateChat).not.toHaveBeenCalled();
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("frozen");
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });
    expect(api.createChat).toHaveBeenCalledOnce();
  });

  it("settles a queued rename when a peer already froze the exact chat", async () => {
    // Break caught: the losing freeze returns the peer's durable frozen state before deleting its local rename job.
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-peer-frozen-waiter-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const firstStore = openStore(path);
    const secondStore = openStore(path);
    const firstApi = createApi();
    const first = new FeishuGroups({ store: firstStore, api: firstApi, ownerOpenId: "ou-owner" });
    await first.ensureChatForFirstReply(thread);
    const second = new FeishuGroups({ store: secondStore, api: createApi(), ownerOpenId: "ou-owner" });
    const queuedRename = first.reconcileChatName({ ...thread, thread: "peer frozen" });

    await expect(second.freezeChatMapping("oc-created")).resolves.toBe(true);
    await expect(first.freezeChatMapping("oc-created")).resolves.toBe(true);
    await expect(queuedRename).resolves.toBe("frozen");

    firstStore.bindThreadChat({ threadId: "thr-1", chatId: "oc-created", projectKey: "project-1" });
    vi.mocked(firstApi.getChat).mockResolvedValueOnce({ name: "remote-old" });
    const nextRename = first.reconcileChatName({ ...thread, thread: "fresh job" });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(nextRename).resolves.toBe("updated");
    expect(firstApi.updateChat).toHaveBeenCalledWith({ chatId: "oc-created", name: "fresh job" });
    expect(firstApi.sendMessage).not.toHaveBeenCalled();
  });

  it("settles a queued rename when the exact mapping disappeared before freeze", async () => {
    // Break caught: the missing-mapping freeze exit cannot find the thread and strands its chat-indexed local job.
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-missing-freeze-waiter-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const store = openStore(path);
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    const queuedRename = groups.reconcileChatName({ ...thread, thread: "mapping disappeared" });
    const lookup = vi.spyOn(store, "findChatMappingByChatId").mockReturnValueOnce(null);

    await expect(groups.freezeChatMapping("oc-created")).resolves.toBe(false);
    await expect(queuedRename).resolves.toBe("unmapped");
    lookup.mockRestore();

    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-created", projectKey: "project-1" });
    vi.mocked(api.getChat).mockResolvedValueOnce({ name: "remote-old" });
    const nextRename = groups.reconcileChatName({ ...thread, thread: "fresh after missing" });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(nextRename).resolves.toBe("updated");
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("waits for a running local rename before settling a missing-mapping freeze", async () => {
    // Break caught: mapping-null cleanup returns while an already-issued local update and durable operation remain running.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const update = deferred<void>();
    vi.mocked(api.getChat).mockResolvedValueOnce({ name: "remote-old" });
    vi.mocked(api.updateChat).mockReturnValueOnce(update.promise);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    const rename = groups.reconcileChatName({ ...thread, thread: "running before missing" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.updateChat).toHaveBeenCalledOnce();
    const lookup = vi.spyOn(store, "findChatMappingByChatId").mockReturnValueOnce(null);

    const freezing = groups.freezeChatMapping("oc-created");
    let settled = false;
    void freezing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    update.resolve();

    await expect(freezing).resolves.toBe(false);
    await expect(rename).resolves.toBe("unmapped");
    expect(store.findChatRenameOperation("oc-created")?.state).toBe("completed");
    lookup.mockRestore();
    expect(api.updateChat).toHaveBeenCalledOnce();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("cancels an async rename after bot-leave before update starts", async () => {
    // Break caught: deleting the rename registration before getChat lets a frozen mapping issue a late update.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const read = deferred<{ name: string; description: string }>();
    vi.mocked(api.getChat).mockReturnValueOnce(read.promise);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);

    const rename = groups.reconcileChatName({ ...thread, thread: "冻结后不能更新" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.getChat).toHaveBeenCalledOnce();
    const freezing = groups.freezeChatMapping("oc-created");
    read.resolve({ name: "修复蓝牙", description: "项目：harness" });

    await expect(freezing).resolves.toBe(true);
    await expect(rename).resolves.toBe("frozen");
    expect(api.updateChat).not.toHaveBeenCalled();
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("frozen");
  });

  it("serializes async renames so the newest desired name wins", async () => {
    // Break caught: an older slow update completes after a newer update and overwrites the final remote/local name.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    vi.mocked(api.getChat).mockResolvedValue({ name: "remote-old", description: "项目：harness" });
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
    expect(applied).toEqual(["旧目标", "最终目标"]);
    expect(store.findThreadChatMapping("thr-1")?.expectedName).toBe("最终目标");
  });

  it("settles old rename waiters and freeze barriers when a replacement job supersedes them", async () => {
    // Break caught: replacing the map entry makes the old flush return early and strands its freeze promise forever.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const oldRead = deferred<{ name: string; description: string }>();
    vi.mocked(api.getChat).mockReturnValueOnce(oldRead.promise).mockResolvedValueOnce({ name: "remote-old", description: "项目：harness" });
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    const oldRename = groups.reconcileChatName({ ...thread, thread: "old" });
    await vi.advanceTimersByTimeAsync(5_000);
    const oldFreeze = groups.freezeChatMapping("oc-created");
    store.markChatMappingState("oc-created", "inactive");
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-new", projectKey: "project-1" });
    const newRename = groups.reconcileChatName({ ...thread, thread: "new" });
    oldRead.resolve({ name: "remote-old", description: "项目：harness" });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(oldRename).resolves.toBe("inactive");
    const oldFreezeResult = await oldFreeze;
    expect(store.findChatMappingByChatId("oc-created")?.state).toBe("frozen");
    expect(oldFreezeResult).toBe(true);
    await expect(newRename).resolves.toBe("updated");
  });

  it("waits for an issued update before freezing and blocks every later update", async () => {
    // Break caught: freeze resolves while an already-issued update or queued newer rename can still mutate the chat.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    vi.mocked(api.getChat).mockResolvedValue({ name: "remote-old" });
    const update = deferred<void>();
    vi.mocked(api.updateChat).mockReturnValueOnce(update.promise);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);

    const rename = groups.reconcileChatName({ ...thread, thread: "已发出的更新" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.updateChat).toHaveBeenCalledOnce();
    const later = groups.reconcileChatName({ ...thread, thread: "不得执行的更新" });
    const freezing = groups.freezeChatMapping("oc-created");
    let freezeSettled = false;
    void freezing.then(() => {
      freezeSettled = true;
    });
    await Promise.resolve();
    expect(freezeSettled).toBe(false);
    update.resolve();

    await expect(freezing).resolves.toBe(true);
    await expect(rename).resolves.toBe("frozen");
    await expect(later).resolves.toBe("frozen");
    await vi.runAllTimersAsync();
    expect(api.updateChat).toHaveBeenCalledOnce();
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("frozen");
  });

  it("serializes rename and freeze across two FeishuGroups instances", async () => {
    // Break caught: process-local rename state lets another instance freeze while a remote update is in flight.
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-cross-instance-freeze-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const firstStore = openStore(path);
    const secondStore = openStore(path);
    const update = deferred<void>();
    const firstApi = createApi();
    vi.mocked(firstApi.getChat).mockResolvedValueOnce({ name: "remote-old" });
    vi.mocked(firstApi.updateChat).mockReturnValueOnce(update.promise);
    const secondApi = createApi();
    const first = new FeishuGroups({ store: firstStore, api: firstApi, ownerOpenId: "ou-owner" });
    await first.ensureChatForFirstReply(thread);
    const second = new FeishuGroups({ store: secondStore, api: secondApi, ownerOpenId: "ou-owner" });

    const rename = first.reconcileChatName({ ...thread, thread: "in flight" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(firstApi.updateChat).toHaveBeenCalledOnce();
    const freezing = second.freezeChatMapping("oc-created");
    let settled = false;
    void freezing.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    update.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(rename).resolves.toBe("updated");
    await expect(freezing).resolves.toBe(true);
    expect(secondStore.findChatMappingByChatId("oc-created")?.state).toBe("frozen");
    await expect(first.reconcileChatName({ ...thread, thread: "after freeze" })).resolves.toBe("frozen");
    expect(firstApi.updateChat).toHaveBeenCalledOnce();
  });

  it("waits for a running rename after its lease expires before freezing", async () => {
    // Break caught: lease takeover freezes while an already-issued stalled update can still return and rename the chat.
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-expired-running-rename-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const firstStore = openStore(path);
    const secondStore = openStore(path);
    let now = 10_000;
    let remoteName = "remote-old";
    const update = deferred<void>();
    const firstApi = createApi();
    vi.mocked(firstApi.getChat).mockResolvedValueOnce({ name: remoteName });
    vi.mocked(firstApi.updateChat).mockImplementationOnce(async ({ name }) => {
      await update.promise;
      remoteName = name;
    });
    const secondApi = createApi();
    vi.mocked(secondApi.getChat).mockImplementation(async () => ({ name: remoteName }));
    const stalledTimers = new ControlledIntervalTimers();
    const first = new FeishuGroups({
      store: firstStore,
      api: firstApi,
      ownerOpenId: "ou-owner",
      ownerToken: "rename-owner",
      now: () => now,
      timers: stalledTimers,
    });
    await first.ensureChatForFirstReply(thread);
    const second = new FeishuGroups({
      store: secondStore,
      api: secondApi,
      ownerOpenId: "ou-owner",
      ownerToken: "freeze-owner",
      now: () => now,
    });

    const rename = first.reconcileChatName({ ...thread, thread: "expired but running" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(firstApi.updateChat).toHaveBeenCalledOnce();
    now = 30_001;
    const freezing = second.freezeChatMapping("oc-created");
    let settled = false;
    void freezing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    update.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(rename).resolves.toBe("updated");
    await expect(freezing).resolves.toBe(true);
    expect(secondStore.findChatMappingByChatId("oc-created")?.state).toBe("frozen");
    expect(remoteName).toBe("expired but running");
    expect(firstApi.updateChat).toHaveBeenCalledOnce();
    expect(secondApi.sendMessage).not.toHaveBeenCalled();
  });

  it("reports typed bounded ambiguity instead of freezing a crashed issued rename", async () => {
    // Break caught: an expired issued operation is silently treated as finished when its remote outcome is unknown.
    vi.useFakeTimers();
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-created", projectKey: "project-1" });
    const operation = store.claimChatRenameOperation({
      chatId: "oc-created",
      ownerToken: "crashed-owner",
      expectedName: "crashed target",
      now: 10_000,
      leaseExpiresAt: 25_000,
    });
    expect(operation?.generation).toBe(1);
    expect(store.markChatRenameOperationIssued("oc-created", 1, "crashed-owner")).toBe(true);
    const api = createApi();
    vi.mocked(api.getChat).mockResolvedValue({ name: "remote-old" });
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      ownerToken: "freeze-owner",
      now: () => 40_001,
    });

    const freezing = groups.freezeChatMapping("oc-created");
    const rejection = expect(freezing).rejects.toMatchObject({
      name: "ChatMutationRecoveryError",
      code: "chat_mutation_ambiguous",
      chatId: "oc-created",
      generation: 1,
    });
    await vi.runAllTimersAsync();
    await rejection;

    expect(store.findChatMappingByChatId("oc-created")?.state).toBe("active");
    expect(store.findChatRenameOperation("oc-created")).toMatchObject({ state: "ambiguous", phase: "issued" });
    expect(api.updateChat).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("rechecks operation recovery when a rename starts as freeze tries to claim", async () => {
    // Break caught: a rename won in the read/claim gap and freeze polled only its lease forever without recovery.
    vi.useFakeTimers();
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-created", projectKey: "project-1" });
    const originalClaim = store.claimChatMutation.bind(store);
    vi.spyOn(store, "claimChatMutation")
      .mockImplementationOnce(() => {
        const operation = store.claimChatRenameOperation({
          chatId: "oc-created",
          ownerToken: "racing-owner",
          expectedName: "racing target",
          now: 10_000,
          leaseExpiresAt: 25_000,
        });
        expect(operation?.generation).toBe(1);
        expect(store.markChatRenameOperationIssued("oc-created", 1, "racing-owner")).toBe(true);
        return false;
      })
      .mockImplementation((input) => {
        throw new Error(`freeze retried without operation recovery: ${originalClaim(input)}`);
      });
    const api = createApi();
    vi.mocked(api.getChat).mockResolvedValue({ name: "remote-old" });
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      ownerToken: "freeze-owner",
      now: () => 40_001,
    });

    const freezing = groups.freezeChatMapping("oc-created");
    const outcome = freezing.catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(ChatMutationRecoveryError);

    expect(store.findChatMappingByChatId("oc-created")?.state).toBe("active");
    expect(api.updateChat).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("recovers an expired prepared rename during ordinary reconciliation", async () => {
    // Break caught: startup reconciliation polls a crashed prepared generation forever instead of revoking and retrying it.
    vi.useFakeTimers();
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-created", projectKey: "project-1" });
    store.claimChatRenameOperation({
      chatId: "oc-created",
      ownerToken: "crashed-owner",
      expectedName: "stale prepared",
      now: 10_000,
      leaseExpiresAt: 25_000,
    });
    const api = createApi();
    vi.mocked(api.getChat).mockResolvedValueOnce({ name: "remote-old" });
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      ownerToken: "recovery-owner",
      now: () => 40_001,
    });

    const rename = groups.reconcileChatName({ ...thread, thread: "fresh after prepared crash" });
    await vi.advanceTimersByTimeAsync(6_000);

    await expect(rename).resolves.toBe("updated");
    expect(api.updateChat).toHaveBeenCalledWith({
      chatId: "oc-created",
      name: "fresh after prepared crash",
    });
    expect(store.findChatRenameOperation("oc-created")).toMatchObject({
      generation: 2,
      state: "completed",
      ownerToken: "recovery-owner",
    });
  });

  it("reconciles an expired issued rename before ordinary reconciliation continues", async () => {
    // Break caught: startup reconciliation polls a crashed issued generation forever or skips its remote outcome.
    vi.useFakeTimers();
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-created", projectKey: "project-1" });
    store.claimChatRenameOperation({
      chatId: "oc-created",
      ownerToken: "crashed-owner",
      expectedName: "stale issued",
      now: 10_000,
      leaseExpiresAt: 25_000,
    });
    store.markChatRenameOperationIssued("oc-created", 1, "crashed-owner");
    const api = createApi();
    vi.mocked(api.getChat)
      .mockResolvedValueOnce({ name: "stale issued" })
      .mockResolvedValueOnce({ name: "stale issued" })
      .mockResolvedValueOnce({ name: "stale issued" });
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      ownerToken: "recovery-owner",
      now: () => 40_001,
    });

    const rename = groups.reconcileChatName({ ...thread, thread: "fresh after issued crash" });
    await vi.advanceTimersByTimeAsync(8_000);

    await expect(rename).resolves.toBe("updated");
    expect(api.updateChat).toHaveBeenCalledWith({
      chatId: "oc-created",
      name: "fresh after issued crash",
    });
    expect(store.findChatRenameOperation("oc-created")).toMatchObject({
      generation: 2,
      state: "completed",
      ownerToken: "recovery-owner",
    });
  });

  it("bounds a hung create and clears its heartbeat and deadline", async () => {
    // Break caught: a never-resolving create keeps its lease heartbeat and caller pending forever.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    vi.mocked(api.createChat).mockReturnValueOnce(deferred<{ chatId: string }>().promise);
    const timers = new ControlledIntervalTimers();
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      timers,
      apiCallTimeoutMs: 1_000,
    });

    const outcome = groups.ensureChatForFirstReply(thread).catch((error: unknown) => error);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await outcome).toBeInstanceOf(GroupCreationInProgressError);
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("pending");
    expect(timers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unrefs and clears heartbeat and deadline handles without throwing from callbacks", async () => {
    // Break caught: background group timers keep the bridge alive or leak after their deadline callback settles work.
    const store = openStore();
    const api = createApi();
    vi.mocked(api.createChat).mockReturnValueOnce(deferred<{ chatId: string }>().promise);
    const unref = vi.fn();
    const clearInterval = vi.fn();
    const clearTimeout = vi.fn();
    let deadlineCallback: (() => void) | undefined;
    const timers: FeishuGroupTimers = {
      setInterval: vi.fn(() => ({ unref }) as unknown as ReturnType<typeof setInterval>),
      clearInterval,
      setTimeout: vi.fn((callback) => {
        deadlineCallback = callback;
        return { unref } as unknown as ReturnType<typeof setTimeout>;
      }),
      clearTimeout,
    };
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      timers,
      apiCallTimeoutMs: 1_000,
    });

    const outcome = groups.ensureChatForFirstReply(thread).catch((error: unknown) => error);
    expect(unref).toHaveBeenCalledTimes(2);
    const createDeadline = deadlineCallback;
    expect(createDeadline).toBeTypeOf("function");
    expect(() => createDeadline?.()).not.toThrow();
    expect(await outcome).toBeInstanceOf(GroupCreationInProgressError);

    expect(unref).toHaveBeenCalledTimes(3);
    expect(clearTimeout).toHaveBeenCalledTimes(2);
    expect(clearInterval).toHaveBeenCalledOnce();
  });

  it("bounds a hung pending-create search and preserves recoverable intent state", async () => {
    // Break caught: a never-resolving visibility search keeps the recovered intent lease and caller pending forever.
    vi.useFakeTimers();
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "create-chat:thr-1:initial",
      kind: "create-chat",
      payload: {
        threadId: "thr-1",
        expectedName: "修复蓝牙",
        uuid: "021117f7430eaec889bd53cde8408211e6ce3df2e06a4c3b45",
      },
      createdAt: 10_000,
    });
    const api = createApi();
    vi.mocked(api.searchBotChats).mockReturnValueOnce(deferred<Array<{ chatId: string; name: string }>>().promise);
    const timers = new ControlledIntervalTimers();
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      now: () => 20_000,
      timers,
      apiCallTimeoutMs: 1_000,
    });

    const outcome = groups.ensureChatForFirstReply(thread).catch((error: unknown) => error);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(outcome).resolves.toMatchObject({ name: "FeishuApiTimeoutError", code: "ETIMEDOUT" });
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("pending");
    expect(timers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds issued update and recovery reads without leaving freeze or timers pending", async () => {
    // Break caught: hung update/get calls keep an ambiguous operation heartbeat or freeze waiter alive forever.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const timers = new ControlledIntervalTimers();
    const groups = new FeishuGroups({
      store,
      api,
      ownerOpenId: "ou-owner",
      ownerToken: "owner-1",
      timers,
      apiCallTimeoutMs: 1_000,
    });
    await groups.ensureChatForFirstReply(thread);
    vi.mocked(api.getChat)
      .mockResolvedValueOnce({ name: "remote-old" })
      .mockReturnValueOnce(deferred<{ name: string }>().promise);
    vi.mocked(api.updateChat).mockReturnValueOnce(deferred<void>().promise);

    const renameOutcome = groups
      .reconcileChatName({ ...thread, thread: "issued timeout" })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.updateChat).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await renameOutcome).toMatchObject({ name: "FeishuApiTimeoutError", code: "ETIMEDOUT" });
    expect(store.findChatRenameOperation("oc-created")).toMatchObject({ state: "ambiguous", phase: "issued" });

    const freezeOutcome = groups.freezeChatMapping("oc-created").catch((error: unknown) => error);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await freezeOutcome).toBeInstanceOf(ChatMutationRecoveryError);
    expect(store.findChatMappingByChatId("oc-created")?.state).toBe("active");
    expect(store.findChatRenameOperation("oc-created")).toMatchObject({ state: "ambiguous", phase: "issued" });
    expect(store.releaseChatMutation("oc-created", "owner-1")).toBe(false);
    expect(timers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("uses the newest inactive replacement instead of resurfacing an older frozen mapping", async () => {
    // Break caught: state-priority lookup treats an old frozen group as terminal after a newer replacement is deleted.
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    store.markChatMappingState("oc-created", "inactive");
    vi.mocked(api.createChat).mockResolvedValueOnce({ chatId: "oc-replacement" });
    await groups.ensureChatForFirstReply(thread);
    await groups.freezeChatMapping("oc-created");
    store.markChatMappingState("oc-replacement", "inactive");
    vi.mocked(api.createChat).mockResolvedValueOnce({ chatId: "oc-next" });

    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-next" });
  });

  it("does not resurrect a historical frozen chat returned for an inactive replacement", async () => {
    // Break caught: late create finalization upserts a historical frozen pair back to active behind a newer row.
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    store.markChatMappingState("oc-created", "inactive");
    vi.mocked(api.createChat).mockResolvedValueOnce({ chatId: "oc-replacement" });
    await groups.ensureChatForFirstReply(thread);
    await groups.freezeChatMapping("oc-created");
    store.markChatMappingState("oc-replacement", "inactive");
    vi.mocked(api.createChat).mockResolvedValueOnce({ chatId: "oc-created" });

    await expect(groups.ensureChatForFirstReply(thread)).rejects.toBeInstanceOf(
      GroupCreationNeedsConfirmationError,
    );

    expect(store.findChatMappingByChatId("oc-created")?.state).toBe("frozen");
    expect(store.findActiveThreadByChatId("oc-created")).toBeNull();
    expect(store.findThreadChatMapping("thr-1")).toMatchObject({
      chatId: "oc-replacement",
      state: "inactive",
    });
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("requires confirmation when a late create result matches a mapping frozen during the request", async () => {
    // Break caught: a finalization conflict is reported as success merely because its exact chat is now frozen.
    const store = openStore();
    const api = createApi();
    const create = deferred<{ chatId: string }>();
    vi.mocked(api.createChat).mockReturnValueOnce(create.promise);
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });

    const lateCreate = groups.ensureChatForFirstReply(thread);
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-late", projectKey: "project-1" });
    store.freezeChatMapping("oc-late");
    create.resolve({ chatId: "oc-late" });

    await expect(lateCreate).rejects.toBeInstanceOf(GroupCreationNeedsConfirmationError);
    expect(store.findChatMappingByChatId("oc-late")?.state).toBe("frozen");
    expect(store.findOutboundIntent("create-chat:thr-1:initial")?.state).toBe("pending");
    expect(api.sendMessage).not.toHaveBeenCalled();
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

    expect(await groups.freezeChatMapping("oc-created")).toBe(true);
    expect(store.findThreadChatMapping("thr-1")?.state).toBe("frozen");
    await expect(groups.ensureChatForFirstReply(thread)).resolves.toEqual({ chatId: "oc-created" });
    expect(api.createChat).toHaveBeenCalledOnce();
  });

  it("freezes an old inactive chat without canceling its active replacement rename", async () => {
    // Break caught: bot-leave for an old chat freezes/cancels the whole thread after a replacement is already active.
    vi.useFakeTimers();
    const store = openStore();
    const api = createApi();
    const groups = new FeishuGroups({ store, api, ownerOpenId: "ou-owner" });
    await groups.ensureChatForFirstReply(thread);
    store.markChatMappingState("oc-created", "inactive");
    vi.mocked(api.createChat).mockResolvedValueOnce({ chatId: "oc-replacement" });
    await groups.ensureChatForFirstReply(thread);
    vi.mocked(api.getChat).mockResolvedValueOnce({ name: "remote-old" });

    const rename = groups.reconcileChatName({ ...thread, thread: "replacement title" });
    expect(await groups.freezeChatMapping("oc-created")).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(rename).resolves.toBe("updated");
    expect(api.updateChat).toHaveBeenCalledWith({ chatId: "oc-replacement", name: "replacement title" });
    expect(store.findChatMappingByChatId("oc-created")?.state).toBe("frozen");
    expect(store.findChatMappingByChatId("oc-replacement")?.state).toBe("active");
  });
});

describe("official Feishu group API", () => {
  it("uploads an avatar image and applies it to a task chat", async () => {
    const upload = vi.fn(async () => ({ image_key: "img-project" }));
    const update = vi.fn(async () => ({ data: {} }));
    const api = createOfficialFeishuGroupApi({
      im: {
        chat: { create: vi.fn(), search: vi.fn(), get: vi.fn(), update },
        image: { create: upload },
      },
    } as never);

    const image = Buffer.from("png");
    await expect(api.uploadChatAvatar({ image })).resolves.toEqual({ imageKey: "img-project" });
    await expect(api.updateChatAvatar({ chatId: "oc-task", imageKey: "img-project" })).resolves.toBeUndefined();
    expect(upload).toHaveBeenCalledWith({ data: { image_type: "avatar", image } });
    expect(update).toHaveBeenCalledWith({ path: { chat_id: "oc-task" }, data: { avatar: "img-project" } });
  });

  it("maps the narrow lifecycle API to the node SDK chat payloads", async () => {
    // Break caught: putting UUID in the body, inviting the calling bot, or using a non-private/non-chat group mode.
    const create = vi.fn(async () => ({ data: { chat_id: "oc-sdk" } }));
    const search = vi.fn(async () => ({
      data: { items: [{ chat_id: "oc-sdk", name: "修复蓝牙" }], has_more: false },
    }));
    const get = vi.fn(async () => ({ data: { name: "old" } }));
    const update = vi.fn(async () => ({ data: {} }));
    const api = createOfficialFeishuGroupApi({ im: { chat: { create, search, get, update } } } as never);

    await expect(
      api.createChat({ name: "修复蓝牙", description: "项目：harness", memberOpenIds: ["ou-owner"], uuid: "uuid-1" }),
    ).resolves.toEqual({ chatId: "oc-sdk" });
    await api.searchBotChats({ exactName: "修复蓝牙" });
    await api.getChat({ chatId: "oc-sdk" });
    await api.updateChat({ chatId: "oc-sdk", name: "new" });
    await api.updateChatDescription({ chatId: "oc-sdk", description: "项目：harness" });

    expect(create).toHaveBeenCalledWith({
      data: {
        name: "修复蓝牙",
        description: "项目：harness",
        user_id_list: ["ou-owner"],
        chat_mode: "group",
        chat_type: "private",
        group_message_type: "chat",
      },
      params: { user_id_type: "open_id", uuid: "uuid-1" },
    });
    expect(search).toHaveBeenCalledWith({
      params: { query: "修复蓝牙", page_size: 100, user_id_type: "open_id" },
    });
    expect(update).toHaveBeenCalledWith({ path: { chat_id: "oc-sdk" }, data: { name: "new" } });
    expect(update).toHaveBeenCalledWith({
      path: { chat_id: "oc-sdk" },
      data: { description: "项目：harness" },
    });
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

    await expect(api.createChat({ name: "x", description: "", memberOpenIds: ["ou-owner"], uuid: "u" })).rejects.toMatchObject({
      name: "FeishuApiError",
      code: 99991400,
      operation: "im.chat.create",
    });
    await expect(api.createChat({ name: "x", description: "", memberOpenIds: ["ou-owner"], uuid: "u" })).rejects.toBeInstanceOf(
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
      createApiWrapper.createChat({ name: "x", description: "", memberOpenIds: ["ou-owner"], uuid: "u" }),
    ).rejects.toBeInstanceOf(FeishuApiResponseError);
    await expect(searchApiWrapper.searchBotChats({ exactName: "x" })).rejects.toBeInstanceOf(
      FeishuApiResponseError,
    );
  });

  it("accepts SDK responses with an omitted code when operation-specific data is valid", async () => {
    // Break caught: SDK-compatible success payloads without an explicit code are rejected despite valid required data.
    const api = createOfficialFeishuGroupApi({
      im: {
        chat: {
          create: vi.fn(),
          search: vi.fn(),
          get: vi.fn(async () => ({ data: { name: "x" } })),
          update: vi.fn(async () => ({ data: {} })),
        },
      },
    } as never);

    await expect(api.getChat({ chatId: "oc" })).resolves.toEqual({ name: "x", description: "" });
    await expect(api.updateChat({ chatId: "oc", name: "x" })).resolves.toBeUndefined();
    await expect(api.updateChatDescription({ chatId: "oc", description: "项目：x" })).resolves.toBeUndefined();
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
