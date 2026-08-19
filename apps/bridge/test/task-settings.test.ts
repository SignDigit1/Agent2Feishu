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
  const sendCard = vi.fn(async () => undefined);
  const updateCard = vi.fn(async () => undefined);
  return { store, listModels, sendCard, updateCard, manager: new TaskSettingsManager({ store, codex: { listModels }, sendCard, updateCard }) };
}

describe("TaskSettingsManager", () => {
  it("opens a dynamic model picker for the mapped task", async () => {
    const { store, listModels, sendCard, manager } = await harness();
    await manager.open({ chatId: "oc-1", eventId: "evt-open" });
    expect(listModels).toHaveBeenCalledWith({ cursor: null, limit: 100, includeHidden: false });
    const serialized = JSON.stringify(sendCard.mock.calls[0]?.[0].card);
    expect(serialized).toContain("Smart");
    expect(serialized).toContain("Fast");
    expect(serialized).toContain("推理强度");
    expect(serialized).toContain("推理速度");
    expect(serialized).not.toContain("Hidden");
    store.close();
  });

  it("previews model-dependent options and saves all settings by updating one card", async () => {
    const { store, sendCard, updateCard, manager } = await harness();
    await manager.previewModel({ chatId: "oc-1", messageId: "om-settings", model: "made-up" });
    expect(store.findThreadModelPreference("thr-1")).toBeNull();
    expect(sendCard).not.toHaveBeenCalled();
    expect(updateCard).not.toHaveBeenCalled();

    await manager.previewModel({ chatId: "oc-1", messageId: "om-settings", model: "gpt-fast" });
    expect(store.findThreadModelPreference("thr-1")).toBeNull();
    expect(updateCard).toHaveBeenCalledWith(expect.objectContaining({ messageId: "om-settings" }));
    expect(JSON.stringify(updateCard.mock.calls[0]?.[0].card)).toContain("模型** · Fast");

    await manager.save({ chatId: "oc-1", messageId: "om-settings", model: "gpt-fast", effort: "high", serviceTier: "fast" });
    expect(store.findThreadModelPreference("thr-1")).toMatchObject({ model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast" });
    expect(JSON.stringify(updateCard.mock.calls[1]?.[0].card)).toContain("设置已保存");
    expect(sendCard).not.toHaveBeenCalled();
    store.close();
  });
});
