import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncStore } from "@codex-feishu/core/store";
import { TaskSettingsManager } from "../src/task-settings.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), "task-settings-"));
  roots.push(root);
  const store = SyncStore.open(path.join(root, "sync.sqlite"));
  store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1", cwd: "/repo" });
  const rolloutPath = path.join(root, "rollout.jsonl");
  await writeFile(rolloutPath, [
    JSON.stringify({ type: "session_meta", payload: { id: "thr-1" } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-smart", effort: "medium", service_tier: "standard" } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-fast", effort: "high", service_tier: "fast" } }),
  ].join("\n"));
  const listModels = vi.fn(async () => ({ data: [
    {
      model: "gpt-smart", displayName: "Smart", isDefault: true, hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "均衡" }], defaultReasoningEffort: "medium",
      serviceTiers: [{ id: "standard", name: "标准", description: "标准速度" }], defaultServiceTier: "standard",
    },
    {
      model: "gpt-fast", displayName: "Fast", isDefault: false, hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "快速" }, { reasoningEffort: "high", description: "深入" }], defaultReasoningEffort: "low",
      serviceTiers: [{ id: "standard", name: "标准", description: "标准速度" }, { id: "fast", name: "快速", description: "更快返回" }], defaultServiceTier: "standard",
    },
    {
      model: "gpt-hidden", displayName: "Hidden", isDefault: false, hidden: true,
      supportedReasoningEfforts: [], defaultReasoningEffort: "medium", serviceTiers: [], defaultServiceTier: null,
    },
  ], nextCursor: null }));
  const readThread = vi.fn(async () => ({ thread: { id: "thr-1", path: rolloutPath } }));
  const sendPersistentCard = vi.fn(async () => ({ messageId: "om-settings" }));
  const messageExists = vi.fn(async () => true);
  const pinCard = vi.fn(async () => undefined);
  const updateCard = vi.fn(async () => undefined);
  let rolloutChanged: (() => void) | undefined;
  const watchRollout = vi.fn((_filePath: string, onChange: () => void) => {
    rolloutChanged = onChange;
    return { close: vi.fn() };
  });
  return {
    store,
    listModels,
    readThread,
    sendPersistentCard,
    messageExists,
    pinCard,
    updateCard,
    emitRolloutChange: () => rolloutChanged?.(),
    watchRollout,
    manager: new TaskSettingsManager({
      store,
      codex: { listModels, readThread },
      sendPersistentCard,
      messageExists,
      pinCard,
      updateCard,
      watchRollout,
    }),
  };
}

describe("TaskSettingsManager", () => {
  it("reads current settings from the joined shared service rather than old rollout settings", async () => {
    const state = await harness();
    const resumeThread = vi.fn(async () => ({ model: "gpt-smart", reasoningEffort: "medium", serviceTier: "standard" }));
    const readThread = vi.fn(async () => ({ thread: { id: "thr-1", path: null } }));
    const manager = new TaskSettingsManager({ store: state.store,
      codex: { isSharedConnection: true, resumeThread, readThread, listModels: state.listModels },
      sendPersistentCard: state.sendPersistentCard, messageExists: state.messageExists, pinCard: state.pinCard, updateCard: state.updateCard,
    });
    await manager.ensureForReply({ chatId: "oc-1" });
    expect(resumeThread).toHaveBeenCalledWith({ threadId: "thr-1", excludeTurns: true });
    expect(JSON.stringify(state.sendPersistentCard.mock.calls[0]?.[0].card)).toContain("模型：Smart");
    await manager.close(); await state.manager.close(); state.store.close();
  });
  it("opens a dynamic model picker for the mapped task", async () => {
    const { store, listModels, readThread, sendPersistentCard, updateCard, manager } = await harness();
    await manager.open({ chatId: "oc-1", eventId: "evt-open" });
    expect(listModels).toHaveBeenCalledWith({ cursor: null, limit: 100, includeHidden: false });
    expect(readThread).toHaveBeenCalledWith("thr-1", false);
    expect(sendPersistentCard).toHaveBeenCalledOnce();
    const serialized = JSON.stringify(sendPersistentCard.mock.calls[0]?.[0].card);
    expect(serialized).toContain("Smart");
    expect(serialized).toContain("Fast");
    expect(serialized).toContain("当前配置");
    expect(serialized).toContain("模型：Fast");
    expect(serialized).toContain("推理强度：高");
    expect(serialized).toContain("推理速度：快速");
    expect(serialized).toContain("推理强度");
    expect(serialized).toContain("推理速度");
    expect(serialized).not.toContain("Hidden");
    expect(serialized).not.toContain("默认");
    expect(store.findThreadModelPreference("thr-1")).toBeNull();
    store.close();
  });

  it("previews model-dependent options and saves all settings by updating one card", async () => {
    const { store, updateCard, manager } = await harness();
    await manager.previewModel({ chatId: "oc-1", messageId: "om-settings", model: "made-up" });
    expect(store.findThreadModelPreference("thr-1")).toBeNull();
    expect(updateCard).not.toHaveBeenCalled();

    await manager.previewModel({ chatId: "oc-1", messageId: "om-settings", model: "gpt-fast" });
    expect(store.findThreadModelPreference("thr-1")).toBeNull();
    expect(updateCard).toHaveBeenCalledWith(expect.objectContaining({ messageId: "om-settings" }));
    expect(JSON.stringify(updateCard.mock.calls[0]?.[0].card)).toContain("模型** · Fast");

    await manager.save({ chatId: "oc-1", messageId: "om-settings", model: "gpt-fast", effort: "high", serviceTier: "fast", processDisplayMode: "detailed", inputMode: "steer" });
    expect(store.findThreadModelPreference("thr-1")).toMatchObject({ model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast", processDisplayMode: "detailed", inputMode: "steer" });
    expect(JSON.stringify(updateCard.mock.calls[1]?.[0].card)).toContain("设置已保存");
    expect(JSON.stringify(updateCard.mock.calls[1]?.[0].card)).toContain("直接引导");
    store.close();
  });

  it("saves the visible standard speed as Codex's null service tier", async () => {
    const state = await harness();
    state.listModels.mockResolvedValueOnce({ data: [{
      model: "gpt-fast", displayName: "Fast", isDefault: true, hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "深入" }], defaultReasoningEffort: "high",
      serviceTiers: [{ id: "priority", name: "Priority", description: "更快返回" }], defaultServiceTier: null,
    }], nextCursor: null });

    await state.manager.save({ chatId: "oc-1", messageId: "om-settings", model: "gpt-fast", effort: "high", serviceTier: "__standard__", processDisplayMode: "compact" });

    expect(state.store.findThreadModelPreference("thr-1")).toMatchObject({ serviceTier: null });
    state.store.close();
  });

  it("creates and pins one persistent settings card before the first reply", async () => {
    const { store, sendPersistentCard, messageExists, pinCard, manager } = await harness();

    await Promise.all([
      manager.ensureForReply({ chatId: "oc-1" }),
      manager.ensureForReply({ chatId: "oc-1" }),
    ]);
    await manager.ensureForReply({ chatId: "oc-1" });

    expect(sendPersistentCard).toHaveBeenCalledOnce();
    expect(pinCard).toHaveBeenCalledOnce();
    expect(pinCard).toHaveBeenCalledWith({ chatId: "oc-1", messageId: "om-settings" });
    expect(messageExists).toHaveBeenCalledWith("om-settings");
    store.close();
  });

  it("refreshes the existing card from the task's current Codex settings", async () => {
    const { store, readThread, updateCard, manager } = await harness();
    await manager.ensureForReply({ chatId: "oc-1" });
    const changedPath = path.join(roots.at(-1)!, "changed-rollout.jsonl");
    await writeFile(changedPath, JSON.stringify({ type: "turn_context", payload: { model: "gpt-smart", effort: "medium", service_tier: "standard" } }));
    readThread.mockResolvedValueOnce({ thread: { id: "thr-1", path: changedPath } });

    await manager.ensureForReply({ chatId: "oc-1" });

    const serialized = JSON.stringify(updateCard.mock.calls.at(-1)?.[0].card);
    expect(serialized).toContain("模型：Smart");
    expect(serialized).toContain("推理强度：中");
    expect(serialized).toContain("推理速度：标准");
    store.close();
  });

  it("debounces desktop setting changes and updates the existing card in place", async () => {
    vi.useFakeTimers();
    try {
      const state = await harness();
      await state.manager.ensureForReply({ chatId: "oc-1" });
      state.updateCard.mockClear();

      state.manager.onSettingsUpdated({ threadId: "thr-1", model: "gpt-smart", reasoningEffort: "medium", serviceTier: "standard" });
      state.manager.onSettingsUpdated({ threadId: "thr-1", model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast" });
      expect(state.updateCard).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(300);

      expect(state.updateCard).toHaveBeenCalledOnce();
      expect(state.updateCard).toHaveBeenCalledWith(expect.objectContaining({ messageId: "om-settings" }));
      const serialized = JSON.stringify(state.updateCard.mock.calls[0]?.[0].card);
      expect(serialized).toContain("模型：Fast");
      expect(serialized).toContain("推理强度：高");
      expect(serialized).toContain("推理速度：快速");
      expect(state.store.findThreadModelPreference("thr-1")).toMatchObject({ model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast" });
      await state.manager.close();
      state.store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("watches the desktop rollout and applies thread_settings_applied to the existing card", async () => {
    vi.useFakeTimers();
    try {
      const state = await harness();
      await state.manager.ensureForReply({ chatId: "oc-1" });
      state.updateCard.mockClear();

      await state.manager.start();
      expect(state.watchRollout).toHaveBeenCalledOnce();
      await appendFile(roots.at(-1)! + "/rollout.jsonl", `\n${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "gpt-smart", reasoning_effort: "medium", service_tier: "default" },
        },
      })}`);
      state.emitRolloutChange();

      await vi.advanceTimersByTimeAsync(75);
      await vi.waitFor(() => expect(state.store.findThreadModelPreference("thr-1")).toMatchObject({ model: "gpt-smart" }));
      await vi.advanceTimersByTimeAsync(300);

      expect(state.updateCard).toHaveBeenCalledOnce();
      const serialized = JSON.stringify(state.updateCard.mock.calls[0]?.[0].card);
      expect(serialized).toContain("模型：Smart");
      expect(serialized).toContain("推理强度：中");
      expect(serialized).toContain("推理速度：标准");
      expect(state.store.findThreadModelPreference("thr-1")).toMatchObject({
        model: "gpt-smart",
        reasoningEffort: "medium",
        serviceTier: null,
      });
      await state.manager.close();
      state.store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recreates the persistent settings card only when Feishu confirms it is gone", async () => {
    const { store, sendPersistentCard, messageExists, pinCard, manager } = await harness();
    await manager.ensureForReply({ chatId: "oc-1" });
    messageExists.mockResolvedValueOnce(false);
    sendPersistentCard.mockResolvedValueOnce({ messageId: "om-replacement" });

    await manager.ensureForReply({ chatId: "oc-1" });

    expect(sendPersistentCard).toHaveBeenCalledTimes(2);
    expect(sendPersistentCard.mock.calls[1]?.[0].idempotencyKey).toContain("om-settings");
    expect(pinCard).toHaveBeenLastCalledWith({ chatId: "oc-1", messageId: "om-replacement" });
    store.close();
  });

  it("does not duplicate the card when existence checking is temporarily unavailable", async () => {
    const warn = vi.fn();
    const state = await harness();
    const manager = new TaskSettingsManager({
      store: state.store,
      codex: { listModels: state.listModels, readThread: state.readThread },
      sendPersistentCard: state.sendPersistentCard,
      messageExists: vi.fn(async () => { throw new Error("temporary Feishu failure"); }),
      pinCard: state.pinCard,
      updateCard: state.updateCard,
      warn,
    });
    await manager.ensureForReply({ chatId: "oc-1" });
    await manager.ensureForReply({ chatId: "oc-1" });

    expect(state.sendPersistentCard).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("existence check"));
    state.store.close();
  });

  it("retries pinning without sending a second card", async () => {
    const state = await harness();
    state.pinCard.mockRejectedValueOnce(new Error("missing top-notice permission"));
    const warn = vi.fn();
    const manager = new TaskSettingsManager({
      store: state.store,
      codex: { listModels: state.listModels, readThread: state.readThread },
      sendPersistentCard: state.sendPersistentCard,
      messageExists: state.messageExists,
      pinCard: state.pinCard,
      updateCard: state.updateCard,
      warn,
    });

    await manager.ensureForReply({ chatId: "oc-1" });
    await manager.ensureForReply({ chatId: "oc-1" });

    expect(state.sendPersistentCard).toHaveBeenCalledOnce();
    expect(state.pinCard).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Unable to pin"));
    state.store.close();
  });
});
