import { mkdtemp, rm } from "node:fs/promises";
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
  const sendPersistentCard = vi.fn(async () => ({ messageId: "om-settings" }));
  const messageExists = vi.fn(async () => true);
  const pinCard = vi.fn(async () => undefined);
  const updateCard = vi.fn(async () => undefined);
  return {
    store,
    listModels,
    sendPersistentCard,
    messageExists,
    pinCard,
    updateCard,
    manager: new TaskSettingsManager({
      store,
      codex: { listModels },
      sendPersistentCard,
      messageExists,
      pinCard,
      updateCard,
    }),
  };
}

describe("TaskSettingsManager", () => {
  it("opens a dynamic model picker for the mapped task", async () => {
    const { store, listModels, sendPersistentCard, updateCard, manager } = await harness();
    await manager.open({ chatId: "oc-1", eventId: "evt-open" });
    expect(listModels).toHaveBeenCalledWith({ cursor: null, limit: 100, includeHidden: false });
    expect(sendPersistentCard).toHaveBeenCalledOnce();
    const serialized = JSON.stringify(updateCard.mock.calls[0]?.[0].card);
    expect(serialized).toContain("Smart");
    expect(serialized).toContain("Fast");
    expect(serialized).toContain("推理强度");
    expect(serialized).toContain("推理速度");
    expect(serialized).not.toContain("Hidden");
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

    await manager.save({ chatId: "oc-1", messageId: "om-settings", model: "gpt-fast", effort: "high", serviceTier: "fast" });
    expect(store.findThreadModelPreference("thr-1")).toMatchObject({ model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast" });
    expect(JSON.stringify(updateCard.mock.calls[1]?.[0].card)).toContain("设置已保存");
    store.close();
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
      codex: { listModels: state.listModels },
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
      codex: { listModels: state.listModels },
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
