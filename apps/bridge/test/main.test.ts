import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncStore } from "@codex-feishu/core/store";
import { sendHookWithin } from "../../hook-client/src/main.js";

import { startBridge, startProductionBridge } from "../src/main.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("startProductionBridge", () => {
  it("composes runtime paths, SQLite, App Server compatibility, groups, SDK sender, and IPC without network", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-"));
    directories.push(root);
    const appServer = { stop: vi.fn(), onNotification: vi.fn(() => () => undefined) };
    const createClient = vi.fn(() => ({ im: {}, cardkit: {} }));
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: {
        applicationSupportDirectory: root,
        databasePath: path.join(root, "sync.sqlite"),
        runDirectory: path.join(root, "run"),
      },
      startAppServer: async () => appServer as never,
      probeCompatibility: async () => ({ mode: "outbound-only" }),
      createClient: createClient as never,
    });

    await bridge.close();
    expect(createClient).toHaveBeenCalledWith({ appId: "app-id", appSecret: "app-secret" });
    expect(appServer.stop).toHaveBeenCalledOnce();
  });

  it("wires admitted Channel messages, bot-leave freeze, App Server notifications, and close lifecycle without network", async () => {
    // Break caught: production composing the desktop outbound half only, leaving Task 6 ingress and inbound streaming disconnected.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-inbound-"));
    directories.push(root);
    let messageHandler: ((message: { eventId: string; messageId: string; chatId: string; senderOpenId: string; text: string; mentionedBot: boolean; createdAt: number; attachments: [] }) => Promise<void>) | undefined;
    let botLeaveHandler: ((event: { chatId: string }) => Promise<void>) | undefined;
    let cardActionHandler: ((action: { chatId: string; action: unknown }) => Promise<void>) | undefined;
    const channel = { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
    const unsubscribe = vi.fn();
    const appServer = {
      stop: vi.fn(),
      onNotification: vi.fn(() => unsubscribe),
      readThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", name: null, preview: "", source: "vscode", status: { type: "idle" } } })),
      listThreads: vi.fn(async () => ({ data: [], nextCursor: null })),
      resumeThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      startTurn: vi.fn(async () => ({ turn: { id: "turn-1" } })),
      interruptTurn: vi.fn(async () => ({})),
    };
    const createChannel = vi.fn((input: { handlers: { message(message: typeof messageHandler extends ((value: infer M) => unknown) ? M : never): Promise<void>; botLeave(event: typeof botLeaveHandler extends ((value: infer M) => unknown) ? M : never): Promise<void>; cardAction(action: typeof cardActionHandler extends ((value: infer M) => unknown) ? M : never): Promise<void> } }) => {
      messageHandler = input.handlers.message as never;
      botLeaveHandler = input.handlers.botLeave as never;
      cardActionHandler = input.handlers.cardAction as never;
      return channel;
    });
    const bridgeClose = vi.fn(async () => undefined);
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef", ownerOpenId: "ou-owner", botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: root },
      startAppServer: async () => appServer as never, probeCompatibility: async () => ({ mode: "full" }), createClient: (() => ({ im: {}, cardkit: {} })) as never,
      createChannel: createChannel as never,
      startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({ orchestrator: {}, close: async () => { await bridgeClose(); await input.onClose?.(); } })) as never,
    });

    expect(channel.connect).toHaveBeenCalledOnce();
    expect(appServer.onNotification).toHaveBeenCalledOnce();
    const peerStore = SyncStore.open(path.join(root, "sync.sqlite"));
    peerStore.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/repo", cwd: "/repo" });
    peerStore.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    peerStore.close();
    await messageHandler?.({ eventId: "evt-1", messageId: "om-1", chatId: "oc-1", senderOpenId: "ou-owner", text: "run", mentionedBot: true, createdAt: 1, attachments: [] });
    // Task 6 forwards normalizeCardAction(...).action.value verbatim.
    await cardActionHandler?.({ chatId: "oc-1", action: { action: "stop", turnId: "turn-1" } });
    await cardActionHandler?.({ chatId: "oc-1", action: { action: "stop", turnId: "old-turn" } });
    expect(appServer.interruptTurn).toHaveBeenCalledTimes(1);
    expect(appServer.interruptTurn).toHaveBeenCalledWith("thr-1", "turn-1");
    await botLeaveHandler?.({ chatId: "oc-unknown" });
    await bridge.close();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(channel.close).toHaveBeenCalledOnce();
    expect(bridgeClose).toHaveBeenCalledOnce();
    expect(appServer.stop).toHaveBeenCalledOnce();
  });
});

describe("startBridge shutdown", () => {
  it("stops accepting IPC then drains an accepted Stop before dependencies close", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-close-"));
    directories.push(root);
    const store = SyncStore.open(path.join(root, "sync.sqlite"));
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project" });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const closeDependencies = vi.fn(() => store.close());
    const createReplyStream = vi.fn(async () => ({ append: async () => pending, finish: async () => undefined }));
    const bridge = await startBridge({
      store,
      runDirectory: path.join(root, "run"),
      installationNonce: "0123456789abcdef0123456789abcdef",
      compatibility: { mode: "full" },
      threadReader: { readThread: vi.fn(), listThreads: vi.fn(async () => []) },
      groups: { ensureChatForFirstReply: vi.fn(), reconcileChatName: vi.fn() },
      sender: {
        sendDesktopRequest: vi.fn(async () => ({ messageId: "om-1" })),
        createReplyStream,
      },
      onClose: closeDependencies,
    });
    const hook = sendHookWithin(1_000, {
      sessionId: "thr-1", turnId: "turn-1", event: "Stop", cwd: "/repo", model: null, prompt: "Fix", lastAssistantMessage: "Done", stopHookActive: false,
    }, { socketPath: path.join(root, "run", "bridge.sock"), installationNonce: "0123456789abcdef0123456789abcdef" });
    await vi.waitFor(() => expect(createReplyStream).toHaveBeenCalledOnce());
    const closing = bridge.close();
    expect(closeDependencies).not.toHaveBeenCalled();
    release();
    await hook;
    await closing;
    expect(closeDependencies).toHaveBeenCalledOnce();
  });

  it("leaves an empty assistant Stop uncommitted in real IPC so its retry can consume the queued continuation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cfs-rs-"));
    directories.push(root);
    const store = SyncStore.open(path.join(root, "sync.sqlite"));
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project" });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-1", createdAt: 1, text: "continue after reply", attachments: [] });
    const bridge = await startBridge({
      store,
      runDirectory: path.join(root, "run"),
      installationNonce: "0123456789abcdef0123456789abcdef",
      compatibility: { mode: "full" },
      threadReader: { readThread: vi.fn(), listThreads: vi.fn(async () => []) },
      groups: { ensureChatForFirstReply: vi.fn(), reconcileChatName: vi.fn() },
      sender: {
        sendDesktopRequest: vi.fn(async () => ({ messageId: "om-request" })),
        createReplyStream: vi.fn(async () => ({ append: async () => undefined, finish: async () => undefined })),
      },
      onClose: () => store.close(),
    });
    const connection = { socketPath: path.join(root, "run", "bridge.sock"), installationNonce: "0123456789abcdef0123456789abcdef" };
    const empty = { sessionId: "thr-1", turnId: "turn-1", event: "Stop" as const, cwd: "/repo", model: null, prompt: null, lastAssistantMessage: "", stopHookActive: false };

    await expect(sendHookWithin(1_000, empty, connection)).rejects.toThrow("closed without a response");
    await expect(sendHookWithin(1_000, { ...empty, lastAssistantMessage: "Recovered" }, connection)).resolves.toEqual({ continuationPrompt: "continue after reply" });
    await bridge.close();
  });

  it("keeps recursive real-bridge Stops from replaying an outer safe-point continuation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cfs-rec-"));
    directories.push(root);
    const store = SyncStore.open(path.join(root, "sync.sqlite"));
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project" });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-1", createdAt: 1, text: "outer continuation", attachments: [] });
    const bridge = await startBridge({
      store,
      runDirectory: path.join(root, "run"),
      installationNonce: "0123456789abcdef0123456789abcdef",
      compatibility: { mode: "full" },
      threadReader: { readThread: vi.fn(), listThreads: vi.fn(async () => []) },
      groups: { ensureChatForFirstReply: vi.fn(), reconcileChatName: vi.fn() },
      sender: {
        sendDesktopRequest: vi.fn(async () => ({ messageId: "om-request" })),
        createReplyStream: vi.fn(async () => ({ append: async () => undefined, finish: async () => undefined })),
      },
      onClose: () => store.close(),
    });
    const connection = { socketPath: path.join(root, "run", "bridge.sock"), installationNonce: "0123456789abcdef0123456789abcdef" };
    const stop = { sessionId: "thr-1", turnId: "turn-1", event: "Stop" as const, cwd: "/repo", model: null, prompt: null, lastAssistantMessage: "Done", stopHookActive: false };

    await expect(sendHookWithin(1_000, stop, connection)).resolves.toEqual({ continuationPrompt: "outer continuation" });
    await expect(sendHookWithin(1_000, { ...stop, stopHookActive: true }, connection)).resolves.toEqual({ continuationPrompt: null });
    await expect(sendHookWithin(1_000, { ...stop, stopHookActive: true }, connection)).resolves.toEqual({ continuationPrompt: null });
    await expect(sendHookWithin(1_000, stop, connection)).resolves.toEqual({ continuationPrompt: "outer continuation" });
    await bridge.close();
  });
});
