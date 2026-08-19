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
    { model: "gpt-smart", displayName: "Smart", isDefault: true, hidden: false },
    { model: "gpt-fast", displayName: "Fast", isDefault: false, hidden: false },
    { model: "gpt-hidden", displayName: "Hidden", isDefault: false, hidden: true },
  ], nextCursor: null }));
  const sendCard = vi.fn(async () => undefined);
  return { store, listModels, sendCard, manager: new TaskSettingsManager({ store, codex: { listModels }, sendCard }) };
}

describe("TaskSettingsManager", () => {
  it("opens a dynamic model picker for the mapped task", async () => {
    const { store, listModels, sendCard, manager } = await harness();
    await manager.open({ chatId: "oc-1", eventId: "evt-open" });
    expect(listModels).toHaveBeenCalledWith({ cursor: null, limit: 100, includeHidden: false });
    const serialized = JSON.stringify(sendCard.mock.calls[0]?.[0].card);
    expect(serialized).toContain("Smart");
    expect(serialized).toContain("Fast");
    expect(serialized).not.toContain("Hidden");
    store.close();
  });

  it("accepts only a current catalog model and persists it for the task", async () => {
    const { store, sendCard, manager } = await harness();
    await manager.selectModel({ chatId: "oc-1", eventId: "evt-select", model: "made-up" });
    expect(store.findThreadModelPreference("thr-1")).toBeNull();
    expect(sendCard).not.toHaveBeenCalled();
    await manager.selectModel({ chatId: "oc-1", eventId: "evt-select-2", model: "gpt-fast" });
    expect(store.findThreadModelPreference("thr-1")?.model).toBe("gpt-fast");
    expect(JSON.stringify(sendCard.mock.calls[0]?.[0].card)).toContain("当前模型：Fast");
    store.close();
  });
});
