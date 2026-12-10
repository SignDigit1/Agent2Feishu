import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncStore } from "@codex-feishu/core/store";

import { ManualGroupBootstrap } from "../src/manual-group-bootstrap.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-manual-group-"));
  directories.push(root);
  const store = SyncStore.open(path.join(root, "sync.sqlite"));
  store.bindThreadChat({ threadId: "thr-existing", chatId: "oc-existing", projectKey: "voice", cwd: "/workspace/VoiceApp" });
  const sendCard = vi.fn(async () => undefined);
  const startThread = vi.fn(async () => ({ thread: { id: "thr-new", cwd: "/workspace/VoiceApp" }, cwd: "/workspace/VoiceApp" }));
  const listThreads = vi.fn(async (input: { archived: boolean; cursor?: string | null }) => {
    if (input.archived) return { data: [{ id: "thr-archived", cwd: "/workspace/JZApp_WEB", updatedAt: 8_000 }], nextCursor: null };
    if (input.cursor === "page-2") return {
      data: [
        { id: "thr-duplicate", cwd: "/workspace/VoiceApp/", updatedAt: 7_000 },
        { id: "thr-harness", cwd: "/workspace/harness", updatedAt: 6_000 },
      ],
      nextCursor: null,
    };
    return {
      data: [
        { id: "thr-voice", cwd: "/workspace/VoiceApp", updatedAt: 10_000 },
        { id: "thr-platform", cwd: "/workspace/IflvizManagementPlatformWeb", updatedAt: 9_000 },
      ],
      nextCursor: "page-2",
    };
  });
  const onMessage = vi.fn(async () => ({ accepted: true as const, state: "started" as const, threadId: "thr-new", turnId: "turn-new" }));
  const refreshProjectNames = vi.fn(async () => false);
  const listProjects = vi.fn(() => [
    { id: "project-voice", name: "VoiceApp", rootPaths: ["/workspace/VoiceApp"] },
    { id: "project-platform", name: "管理平台", rootPaths: ["/workspace/IflvizManagementPlatformWeb"] },
  ]);
  const bootstrap = new ManualGroupBootstrap({
    store,
    codex: { startThread, listThreads },
    inbound: { onMessage },
    sendCard,
    projectNames: { refresh: refreshProjectNames, listProjects },
    now: () => 10_000,
  });
  const message = { eventId: "evt-first", messageId: "om-first", chatId: "oc-manual", senderOpenId: "ou-owner", text: "实现登录页", mentionedBot: false, createdAt: 9_000, attachments: [] };
  return { store, sendCard, startThread, listThreads, onMessage, refreshProjectNames, listProjects, bootstrap, message };
}

describe("ManualGroupBootstrap", () => {
  it("offers configured Codex projects instead of historical task directories", async () => {
    const { store, sendCard, startThread, listThreads, onMessage, refreshProjectNames, bootstrap, message } = await harness();
    await bootstrap.onMessage(message);
    expect(sendCard).toHaveBeenCalledOnce();
    const sent = sendCard.mock.calls[0]?.[0];
    const actions = sent?.card.body.elements.flatMap((element) => element.tag === "button" && Array.isArray(element.behaviors) ? element.behaviors as Array<{ value: { requestRef: string; projectRef: string } }> : []);
    expect(JSON.stringify(sent?.card)).not.toContain("JZApp_WEB");
    expect(JSON.stringify(sent?.card)).not.toContain("harness");
    expect(JSON.stringify(sent?.card)).toContain("管理平台");
    expect(JSON.stringify(sent?.card).match(/VoiceApp/g)).toHaveLength(1);
    expect(listThreads).not.toHaveBeenCalled();
    expect(refreshProjectNames).toHaveBeenCalledOnce();
    const projectAction = actions?.find((action) => action.value.projectRef !== "recent" && JSON.stringify(sent?.card).includes("VoiceApp"))?.value;
    expect(projectAction).toBeDefined();

    await bootstrap.onCardAction({ chatId: message.chatId, requestRef: projectAction!.requestRef, projectRef: projectAction!.projectRef });

    expect(startThread).toHaveBeenCalledWith({ cwd: "/workspace/VoiceApp", approvalPolicy: "on-request", sandbox: "workspace-write", threadSource: "vscode" });
    expect(store.findActiveThreadByChatId(message.chatId)).toEqual({ threadId: "thr-new", chatId: message.chatId, projectKey: "voice", cwd: "/workspace/VoiceApp" });
    expect(onMessage).toHaveBeenCalledWith(message, { freshThreadId: "thr-new" });
    await bootstrap.onCardAction({ chatId: message.chatId, requestRef: projectAction!.requestRef, projectRef: projectAction!.projectRef });
    expect(startThread).toHaveBeenCalledTimes(1);
    store.close();
  });

  it("offers only Recent when Codex has no configured workspace", async () => {
    const { store, sendCard, listThreads, listProjects, bootstrap, message } = await harness();
    listProjects.mockReturnValueOnce([]);

    await bootstrap.onMessage(message);

    const serialized = JSON.stringify(sendCard.mock.calls[0]?.[0].card);
    expect(serialized).toContain("最近");
    expect(serialized).not.toContain("VoiceApp");
    expect(serialized).not.toContain("JZApp_WEB");
    expect(serialized).not.toContain("harness");
    expect(listThreads).not.toHaveBeenCalled();
    store.close();
  });

  it("keeps the project picker retryable when macOS denies project access", async () => {
    const { store, sendCard, startThread, bootstrap, message } = await harness();
    startThread.mockRejectedValueOnce(new Error("failed to load configuration: Operation not permitted (os error 1)"));
    await bootstrap.onMessage(message);
    const picker = sendCard.mock.calls[0]?.[0];
    const action = picker?.card.body.elements
      .flatMap((element) => element.tag === "button" && Array.isArray(element.behaviors) ? element.behaviors as Array<{ value: { requestRef: string; projectRef: string } }> : [])
      .find((candidate) => candidate.value.projectRef !== "recent")?.value;

    await bootstrap.onCardAction({ chatId: message.chatId, requestRef: action!.requestRef, projectRef: action!.projectRef });

    expect(store.findOutboundIntent(action!.requestRef)).toMatchObject({
      state: "pending",
      payload: expect.objectContaining({ phase: "selecting" }),
    });
    expect(JSON.stringify(sendCard.mock.calls[1]?.[0].card)).toContain("无法创建 Codex 任务");

    await bootstrap.onCardAction({ chatId: message.chatId, requestRef: action!.requestRef, projectRef: action!.projectRef });
    expect(startThread).toHaveBeenCalledTimes(2);
    expect(store.findActiveThreadByChatId(message.chatId)).toMatchObject({ threadId: "thr-new" });
    store.close();
  });

  it("creates an unassociated task and retries only the idempotent picker send", async () => {
    const { store, sendCard, startThread, bootstrap, message } = await harness();
    await bootstrap.onMessage(message);
    await bootstrap.onMessage({ ...message, eventId: "evt-later", messageId: "om-later", text: "later" });
    expect(sendCard).toHaveBeenCalledTimes(2);
    expect(sendCard.mock.calls[0]?.[0].idempotencyKey).toBe(sendCard.mock.calls[1]?.[0].idempotencyKey);
    const actions = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element) => element.tag === "button" && Array.isArray(element.behaviors) ? element.behaviors as Array<{ value: { requestRef: string; projectRef: string } }> : []);
    expect(JSON.stringify(sendCard.mock.calls[0]?.[0].card)).toContain("最近");
    const noProject = actions?.find((action) => action.value.projectRef === "recent")?.value;

    await bootstrap.onCardAction({ chatId: message.chatId, requestRef: noProject!.requestRef, projectRef: "recent" });

    expect(startThread).toHaveBeenCalledWith({ approvalPolicy: "on-request", sandbox: "workspace-write", threadSource: "vscode" });
    expect(store.findActiveThreadByChatId(message.chatId)).toMatchObject({ threadId: "thr-new", projectKey: "manual:thr-new" });
    store.close();
  });
});
