import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncStore } from "@codex-feishu/core/store";
import { sendHookWithin } from "../../hook-client/src/main.js";

import { InboundRunner } from "../src/inbound-runner.js";
import { approvalGenerationRef } from "../src/approvals.js";
import { isDesktopMirrorText, markDesktopMirrorText } from "../src/feishu-outbound.js";
import { startBridge, startProductionBridge } from "../src/main.js";

const directories: string[] = [];

function cardActions(element: Record<string, unknown>): Array<{ value: Record<string, unknown> }> {
  if (Array.isArray(element.actions)) return element.actions as Array<{ value: Record<string, unknown> }>;
  if (element.tag !== "button" || !Array.isArray(element.behaviors)) return [];
  return element.behaviors
    .filter((behavior): behavior is { type: "callback"; value: Record<string, unknown> } => (
      typeof behavior === "object" && behavior !== null && behavior.type === "callback" &&
      typeof behavior.value === "object" && behavior.value !== null
    ))
    .map((behavior) => ({ value: behavior.value }));
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function aggregateLeaves(error: unknown): unknown[] {
  if (!(error instanceof AggregateError)) return [error];
  return error.errors.flatMap(aggregateLeaves);
}

describe("startProductionBridge", () => {
  it("creates and binds a new Codex task from the first message in a manually created group", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-manual-group-production-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-existing", chatId: "oc-existing", projectKey: "voice", cwd: "/workspace/VoiceApp" });
    seed.close();
    let messageHandler: ((message: { eventId: string; messageId: string; chatId: string; senderOpenId: string; text: string; mentionedBot: boolean; createdAt: number; attachments: [] }) => Promise<void>) | undefined;
    let cardActionHandler: ((action: { operatorOpenId: string; chatId: string; action: unknown }) => Promise<void>) | undefined;
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-project-picker" } }));
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-project-picker" } }));
    const uiDelivery = { send: vi.fn(async () => ({ status: "accepted" as const })) };
    const appServer = {
      stop: vi.fn(),
      onNotification: vi.fn(() => vi.fn()),
      listThreads: vi.fn(async (input: { archived: boolean }) => ({
        data: input.archived ? [] : [{ id: "thr-existing", cwd: "/workspace/VoiceApp", updatedAt: 1 }],
        nextCursor: null,
      })),
      listModels: vi.fn(async () => ({ data: [{
        model: "gpt-default", displayName: "Default", isDefault: true, hidden: false,
        supportedReasoningEfforts: [], defaultReasoningEffort: "medium", serviceTiers: [], defaultServiceTier: null,
      }], nextCursor: null })),
      startThread: vi.fn(async () => ({ thread: { id: "thr-created", cwd: "/workspace/VoiceApp" }, cwd: "/workspace/VoiceApp" })),
      readThread: vi.fn(async () => ({ thread: { id: "thr-created", cwd: "/workspace/VoiceApp", status: { type: "idle" } } })),
      resumeThread: vi.fn(async () => { throw Object.assign(new Error("thread thr-created already has an active writer"), { name: "JsonRpcError" }); }),
      startTurn: vi.fn(async () => ({ turn: { id: "turn-created" } })),
      interruptTurn: vi.fn(),
    };
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
      startAppServer: async () => appServer as never,
      probeCompatibility: async () => ({ mode: "full" }),
      projectNames: {
        refresh: vi.fn(async () => false),
        nameForThread: vi.fn(() => "VoiceApp"),
        listProjects: vi.fn(() => [{ id: "project-voice", name: "VoiceApp", rootPaths: ["/workspace/VoiceApp"] }]),
      },
      createClient: (() => ({
        im: { v1: { message: { create: messageCreate }, messageResource: {} } },
        cardkit: { v1: { card: { create: cardCreate }, cardElement: {} } },
      })) as never,
      createChannel: ((input: { handlers: { message(message: Parameters<NonNullable<typeof messageHandler>>[0]): Promise<void>; cardAction(action: Parameters<NonNullable<typeof cardActionHandler>>[0]): Promise<void> } }) => {
        messageHandler = input.handlers.message;
        cardActionHandler = input.handlers.cardAction;
        return { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
      }) as never,
      createHistoryPoller: (() => ({ start: vi.fn(async () => undefined), close: vi.fn(async () => undefined) })) as never,
      startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({
        orchestrator: { onNotification: vi.fn(async () => undefined), scheduleUiProcessing: vi.fn() },
        close: async () => { await input.onClose?.(); },
      })) as never,
      uiDelivery,
    });
    const firstMessage = { eventId: "evt-first", messageId: "om-first", chatId: "oc-manual", senderOpenId: "ou-owner", text: "实现登录页", mentionedBot: false, createdAt: 1, attachments: [] as const };
    await messageHandler?.(firstMessage);
    await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledOnce());
    const card = JSON.parse(cardCreate.mock.calls[0]?.[0].data.data as string) as { body: { elements: Array<{ tag: string; behaviors?: Array<{ value: { action: string; requestRef: string; projectRef: string } }> }> } };
    const projectAction = card.body.elements.flatMap((element) => element.behaviors ?? []).find((behavior) => behavior.value.projectRef !== "recent")?.value;
    expect(projectAction).toBeDefined();

    await cardActionHandler?.({ operatorOpenId: "ou-owner", chatId: "oc-manual", action: projectAction });

    expect(appServer.startThread).toHaveBeenCalledWith({ cwd: "/workspace/VoiceApp", approvalPolicy: "on-request", sandbox: "workspace-write", threadSource: "vscode" });
    expect(appServer.resumeThread).not.toHaveBeenCalled();
    expect(appServer.startTurn).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr-created", cwd: "/workspace/VoiceApp" }));
    expect(uiDelivery.send).not.toHaveBeenCalled();
    const peer = SyncStore.open(databasePath);
    expect(peer.findActiveThreadByChatId("oc-manual")).toEqual({ threadId: "thr-created", chatId: "oc-manual", projectKey: "voice", cwd: "/workspace/VoiceApp" });
    peer.close();
    await bridge.close();
  });

  it("wires the default queue path for an existing desktop writer without reopening it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-ui-delivery-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-ui", chatId: "oc-ui", projectKey: "/repo", cwd: "/repo" });
    seed.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    seed.recordDesktopMirrorMessage("om-desktop-mirror");
    seed.close();
    let messageHandler: ((message: { eventId: string; messageId: string; chatId: string; senderOpenId: string; text: string; mentionedBot: boolean; createdAt: number; attachments: [] }) => Promise<void>) | undefined;
    let historyDeliver: typeof messageHandler;
    const wakeDesktopThread = vi.fn(async () => undefined);
    let releaseQueue!: () => void;
    const queueGate = new Promise<void>(resolve => { releaseQueue = resolve; });
    const appServer = {
      stop: vi.fn(),
      onNotification: vi.fn(() => vi.fn()),
      readThread: vi.fn(async () => ({ thread: { id: "thr-ui", cwd: "/repo", status: { type: "idle" } } })),
      resumeThread: vi.fn(),
      addToThreadQueue: vi.fn(async (input: { clientUserMessageId: string }) => {
        await queueGate;
        return { queuedSubmission: { id: "q-ui", clientUserMessageId: input.clientUserMessageId } };
      }),
      startTurn: vi.fn(),
      interruptTurn: vi.fn(),
    };
    const scheduleUiProcessing = vi.fn();
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
      startAppServer: async () => appServer as never,
      probeCompatibility: async () => ({ mode: "full" }),
      createClient: (() => ({ im: { v1: { message: {}, messageResource: {} } }, cardkit: { v1: { card: {}, cardElement: {} } } })) as never,
      createChannel: ((input: { handlers: { message(message: Parameters<NonNullable<typeof messageHandler>>[0]): Promise<void> } }) => {
        messageHandler = input.handlers.message;
        return { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
      }) as never,
      createHistoryPoller: ((input: { onMessage: NonNullable<typeof messageHandler> }) => {
        historyDeliver = input.onMessage;
        return { start: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
      }) as never,
      startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({
        orchestrator: { onNotification: vi.fn(async () => undefined), scheduleUiProcessing },
        close: async () => { await input.onClose?.(); },
      })) as never,
      wakeDesktopThread,
    });

    await messageHandler?.({ eventId: "evt-mirror", messageId: "om-desktop-mirror", chatId: "oc-ui", senderOpenId: "ou-owner", text: "电脑原始输入", mentionedBot: false, createdAt: 1, attachments: [] });
    await historyDeliver?.({ eventId: "poll:om-desktop-mirror", messageId: "om-desktop-mirror", chatId: "oc-ui", senderOpenId: "ou-owner", text: "电脑原始输入", mentionedBot: false, createdAt: 1, attachments: [] });
    await messageHandler?.({ eventId: "evt-marked-mirror", messageId: "om-event-before-response", chatId: "oc-ui", senderOpenId: "ou-owner", text: markDesktopMirrorText("电脑原始输入"), mentionedBot: false, createdAt: 1, attachments: [] });
    expect(appServer.addToThreadQueue).not.toHaveBeenCalled();

    await messageHandler?.({ eventId: "evt-ui", messageId: "om-ui", chatId: "oc-ui", senderOpenId: "ou-owner", text: "继续处理", mentionedBot: false, createdAt: Date.now(), attachments: [] });
    const receiptStore = SyncStore.open(databasePath);
    expect(receiptStore.findOutboundIntent("feishu-receipt:om-ui")?.state).toBe("pending");
    receiptStore.close();
    expect(wakeDesktopThread).not.toHaveBeenCalled();
    releaseQueue();
    await vi.waitFor(() => expect(wakeDesktopThread).toHaveBeenCalledExactlyOnceWith("thr-ui"));
    expect(appServer.addToThreadQueue).toHaveBeenCalledExactlyOnceWith({ threadId: "thr-ui", clientUserMessageId: "feishu:om-ui",
      input: [{ type: "text", text: "继续处理", text_elements: [] }],
    });
    expect(appServer.resumeThread).not.toHaveBeenCalled();
    expect(appServer.startTurn).not.toHaveBeenCalled();
    expect(scheduleUiProcessing).not.toHaveBeenCalled(); // Wait for the actual desktop turn, not queue acknowledgement.
    const peer = SyncStore.open(databasePath);
    expect(peer.findOutboundIntent("desktop-queue-cutover:v1")?.state).toBe("completed");
    peer.close();
    await bridge.close();
  });

  it("starts the history fallback after WebSocket connect and closes it first", async () => {
    // Break caught: the poller is never wired in production, or it can admit
    // a message after channel/dependency shutdown has already begun.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-history-wiring-"));
    directories.push(root);
    const order: string[] = [];
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: root },
      startAppServer: async () => ({ stop: vi.fn(), onNotification: vi.fn(() => vi.fn()) }) as never,
      probeCompatibility: async () => ({ mode: "outbound-only" }),
      createClient: (() => ({
        im: { v1: { message: {}, messageResource: {} } },
        cardkit: { v1: { card: {}, cardElement: {} } },
      })) as never,
      createChannel: (() => ({
        connect: async () => { order.push("channel-connect"); },
        close: async () => { order.push("channel-close"); },
      })) as never,
      createHistoryPoller: (() => ({
        start: async () => { order.push("poller-start"); },
        close: async () => { order.push("poller-close"); },
      })) as never,
      startBridge: vi.fn(async (input) => ({
        orchestrator: { onNotification: vi.fn(async () => undefined) },
        close: async () => { await input.onClose?.(); },
      }) as never),
    });

    expect(order).toEqual(["channel-connect", "poller-start"]);
    await bridge.close();
    expect(order).toEqual(["channel-connect", "poller-start", "poller-close", "channel-close"]);
  });

  it("applies the documented workspace-write default before a polled mobile message", async () => {
    // Break caught: existing/new mapped projects have no policy row, so every
    // correctly admitted mobile message is silently rejected as missing_policy.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-history-default-policy-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/repo", cwd: "/repo" });
    expect(seed.findProjectPolicy("/repo")).toBeNull();
    seed.close();
    let deliver: ((message: {
      eventId: string;
      messageId: string;
      chatId: string;
      senderOpenId: string;
      text: string;
      mentionedBot: boolean;
      createdAt: number;
      attachments: [];
    }) => Promise<void> | void) | undefined;
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
      startAppServer: async () => ({ stop: vi.fn(), onNotification: vi.fn(() => vi.fn()) }) as never,
      probeCompatibility: async () => ({ mode: "outbound-only" }),
      createClient: (() => ({
        im: { v1: { message: {}, messageResource: {} } },
        cardkit: { v1: { card: {}, cardElement: {} } },
      })) as never,
      createChannel: (() => ({ connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) })) as never,
      createHistoryPoller: ((input) => {
        deliver = input.onMessage;
        return { start: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
      }) as never,
      startBridge: vi.fn(async (input) => ({
        orchestrator: { onNotification: vi.fn(async () => undefined) },
        close: async () => { await input.onClose?.(); },
      }) as never),
    });

    await deliver!({
      eventId: "poll:om-1",
      messageId: "om-1",
      chatId: "oc-1",
      senderOpenId: "ou-owner",
      text: "测试",
      mentionedBot: true,
      createdAt: 1,
      attachments: [],
    });
    const peer = SyncStore.open(databasePath);
    expect(peer.findProjectPolicy("/repo")).toMatchObject({ accessMode: "workspace-write" });
    peer.close();
    await bridge.close();
  });

  it("wires the user mute operation into every mapped desktop send", async () => {
    // Break caught: production configures automatic mute only for newly
    // created groups, so historical mapped groups never receive it.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-send-mute-"));
    directories.push(root);
    const muteChat = vi.fn(async () => undefined);
    const sendTextMessage = vi.fn(async () => ({ messageId: "om-user" }));
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-1" } }));
    let sender: {
      sendDesktopRequest(input: { chatId: string; turnId: string; text: string; idempotencyKey: string }): Promise<{ messageId: string }>;
    } | undefined;
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      userAuth: { muteChat, sendTextMessage },
      paths: { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: root },
      startAppServer: async () => ({ stop: vi.fn(), onNotification: vi.fn(() => vi.fn()) }) as never,
      probeCompatibility: async () => ({ mode: "outbound-only" }),
      createClient: (() => ({
        im: { v1: { message: { create: messageCreate } } },
        cardkit: { v1: { card: {}, cardElement: {} } },
      })) as never,
      createChannel: (() => ({ connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) })) as never,
      startBridge: vi.fn(async (input) => {
        sender = input.sender;
        return { orchestrator: { onNotification: vi.fn(async () => undefined) }, close: async () => { await input.onClose?.(); } } as never;
      }),
    });

    await sender!.sendDesktopRequest({ chatId: "oc-existing", turnId: "turn-1", text: "继续", idempotencyKey: "request-1" });

    expect(muteChat).toHaveBeenCalledOnce();
    expect(muteChat).toHaveBeenCalledWith("oc-existing");
    expect(sendTextMessage).toHaveBeenCalledWith(
      "oc-existing",
      expect.any(String),
      expect.stringMatching(/^[a-f0-9]{50}$/u),
    );
    expect(isDesktopMirrorText(sendTextMessage.mock.calls[0]![1])).toBe(true);
    expect(messageCreate).not.toHaveBeenCalled();
    await bridge.close();
  });

  it.each([
    ["completed", "legacy"], ["failed", "legacy"], ["completed", "paginated"], ["failed", "paginated"],
  ])("provides %s turns from %s history to the existing task observer", async (status, historyMode) => {
    const error = status === "failed" ? {
      codexErrorInfo: "misalignmentPolicyViolation", misalignment: { detailedExplanation: "审查说明" },
    } : null;
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-existing-task-reader-"));
    directories.push(root);
    const completedAt = Math.floor(Date.now() / 1_000);
    const userItems = [
      { type: "userMessage", id: "user-first", clientId: null, content: [{ type: "text", text: "首条输入" }] },
      { type: "userMessage", id: "user-steering", clientId: null, content: [{ type: "text", text: "补充输入" }] },
    ];
    const appServer = {
      stop: vi.fn(),
      onNotification: vi.fn(() => vi.fn()),
      listThreads: vi.fn(async () => ({ data: [], nextCursor: null })),
      readThread: vi.fn(async () => ({
        thread: {
          id: "thr-existing",
          cwd: "/repo",
          name: "Existing task",
          preview: "Existing task",
          source: "vscode",
          gitInfo: { sha: "abc", branch: "main", originUrl: "git@example/harness.git" },
          updatedAt: 2_001,
          historyMode,
          path: "/removed/legacy-rollout.jsonl",
          turns: [{
            id: "turn-new",
            status,
            error,
            completedAt,
            items: [{ type: "agentMessage", text: "New reply", phase: "final_answer" }],
          }],
        },
      })),
      listTurns: vi.fn(async () => ({ data: [{
        id: "turn-new", status, error, completedAt,
        items: [{ type: "agentMessage", text: "New reply", phase: "final_answer" }],
      }, {
        id: "turn-historical", status: "completed", error: null, completedAt: completedAt - 7_200,
        items: [{ type: "agentMessage", text: "历史结论不补发", phase: "final_answer" }],
      }], nextCursor: null })),
      listItems: vi.fn(async () => ({ data: userItems.map((item) => ({ turnId: "turn-new", item })), nextCursor: null })),
    };
    let observed: unknown;
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: root },
      startAppServer: async () => appServer as never,
      probeCompatibility: async () => ({ mode: "full" }),
      createClient: (() => ({ im: { v1: { message: {}, messageResource: {} } }, cardkit: { v1: { card: {}, cardElement: {} } } })) as never,
      createChannel: (() => ({ connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) })) as never,
      startBridge: vi.fn(async (input) => {
        observed = await input.threadReader?.readThread("thr-existing", true);
        return { orchestrator: { onNotification: vi.fn(async () => undefined) }, close: async () => { await input.onClose?.(); } } as never;
      }),
    });

    if (historyMode === "paginated") {
      expect(appServer.readThread).toHaveBeenCalledWith("thr-existing", false);
      expect(appServer.readThread).not.toHaveBeenCalledWith("thr-existing", true);
      expect(appServer.listTurns).toHaveBeenCalledWith({ threadId: "thr-existing", cursor: null, limit: 20, sortDirection: "desc", itemsView: "summary" });
      expect(appServer.listItems).toHaveBeenCalledWith({ threadId: "thr-existing", turnId: "turn-new", cursor: null, limit: 50, sortDirection: "asc" });
      expect(observed).toMatchObject({ thread: { path: null } });
    } else {
      expect(appServer.readThread).toHaveBeenCalledWith("thr-existing", true);
      expect(appServer.listTurns).not.toHaveBeenCalled();
    }
    expect(observed).toEqual({ thread: expect.objectContaining({
      gitInfo: { sha: "abc", branch: "main", originUrl: "git@example/harness.git" },
      updatedAt: 2_001,
      turns: [{
        id: "turn-new",
        status,
        error,
        completedAt,
        items: [...(historyMode === "paginated" ? userItems : []), { type: "agentMessage", text: "New reply", phase: "final_answer" }],
      }],
    }) });
    await bridge.close();
  });

  it("routes admitted approval cards to the manager and writes the exact App Server response once", async () => {
    // Break caught: production sending an approval card without its callback
    // reaching the JSON-RPC request, or confusing approval actions with stop.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-approval-"));
    directories.push(root);
    let notificationHandler: ((notification: unknown) => void) | undefined;
    let cardActionHandler: ((action: { operatorOpenId: string; chatId: string; action: unknown }) => Promise<void>) | undefined;
    let messageHandler: ((message: { senderOpenId: string; chatId: string; text: string; eventId: string; messageId: string; mentionedBot: boolean; createdAt: number; attachments: [] }) => Promise<void>) | undefined;
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-approval-1" } }));
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-approval-1" } }));
    const appServer = {
      stop: vi.fn(),
      onNotification: vi.fn((handler: (notification: unknown) => void) => { notificationHandler = handler; return vi.fn(); }),
      respondToApproval: vi.fn(),
      readThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", name: null, preview: "", source: "vscode", status: { type: "idle" } } })),
      listThreads: vi.fn(async () => ({ data: [], nextCursor: null })),
      resumeThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      startTurn: vi.fn(async () => ({ turn: { id: "turn-1" } })),
      interruptTurn: vi.fn(async () => ({})),
    };
    const channel = { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef", ownerOpenId: "ou-owner", botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      notificationMode: "smart",
      readLockState: async () => true,
      paths: { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: root },
      startAppServer: async () => appServer as never, probeCompatibility: async () => ({ mode: "full" }),
      createClient: (() => ({ im: { v1: { message: { create: messageCreate, reply: vi.fn() } } }, cardkit: { v1: { card: { create: cardCreate, update: vi.fn(), settings: vi.fn() }, cardElement: { content: vi.fn() } } } })) as never,
      createChannel: ((input: { handlers: { cardAction(action: { operatorOpenId: string; chatId: string; action: unknown }): Promise<void>; message(message: Parameters<NonNullable<typeof messageHandler>>[0]): Promise<void> } }) => { cardActionHandler = input.handlers.cardAction; messageHandler = input.handlers.message; return channel; }) as never,
      startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({ orchestrator: { onNotification: vi.fn(async () => undefined) }, close: async () => { await input.onClose?.(); } })) as never,
    });
    const peer = SyncStore.open(path.join(root, "sync.sqlite"));
    peer.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/repo", cwd: "/repo" });
    peer.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    peer.close();

    notificationHandler?.({ id: "approval-7", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1, reason: "need write",
      availableDecisions: ["accept", "decline"],
    } });
    await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledOnce());
    const card = JSON.parse(cardCreate.mock.calls[0]?.[0].data.data as string) as { body: { elements: Array<{ actions?: Array<{ value: unknown }> }> } };
    const action = card.body.elements.flatMap(cardActions).find((button) => (button.value as { decision?: string }).decision === "allow-once")?.value;
    await cardActionHandler?.({ operatorOpenId: "ou-owner", chatId: "oc-1", action });

    expect(messageCreate).toHaveBeenCalledOnce();
    expect(card.body.elements[0]).toMatchObject({
      tag: "markdown",
      content: '<at id="ou-owner"></at> 有操作等待批准',
    });
    expect(appServer.respondToApproval).toHaveBeenCalledTimes(1);
    expect(appServer.respondToApproval).toHaveBeenCalledWith("approval-7", { decision: "accept" });
    await cardActionHandler?.({ operatorOpenId: "ou-owner", chatId: "oc-1", action: { action: "project-mode-open", threadId: "thr-1" } });
    await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledTimes(2));
    await messageHandler?.({ senderOpenId: "ou-owner", chatId: "oc-1", text: "权限", eventId: "evt-permissions", messageId: "om-permissions", mentionedBot: true, createdAt: 1, attachments: [] });
    await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledTimes(3));
    expect(appServer.startTurn).not.toHaveBeenCalled();
    await bridge.close();
  });

  it("mirrors a desktop-owned approval to Feishu and returns the card decision through desktop IPC", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-desktop-approval-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-desktop", chatId: "oc-desktop", projectKey: root, cwd: root });
    seed.saveProjectPolicy({ projectKey: root, accessMode: "workspace-write" });
    seed.close();
    let cardActionHandler: ((action: { operatorOpenId: string; chatId: string; updateToken?: string; action: unknown }) => Promise<void>) | undefined;
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-desktop-approval" } }));
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-desktop-approval" } }));
    const request = vi.fn(async () => ({ code: 0, data: {} }));
    const desktopApprovalIpc = {
      snapshot: vi.fn(async () => ({ ownerClientId: "desktop-owner", requests: [{
        id: 29,
        method: "item/commandExecution/requestApproval" as const,
        params: {
          threadId: "thr-desktop", turnId: "turn-desktop", itemId: "item-desktop", startedAtMs: 1,
          command: "pnpm test", cwd: root, availableDecisions: ["accept", "decline"],
        },
      }] })),
      respond: vi.fn(async () => undefined),
    };
    const appServer = {
      stop: vi.fn(),
      onNotification: vi.fn(() => vi.fn()),
      respondToApproval: vi.fn(),
      readThread: vi.fn(async () => ({ thread: {
        id: "thr-desktop", cwd: root, name: null, preview: "", source: "vscode", turns: [],
        status: { type: "active", activeFlags: ["waitingOnApproval"] },
      } })),
      listThreads: vi.fn(async () => ({ data: [], nextCursor: null })),
    };
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef", ownerOpenId: "ou-owner", botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
      startAppServer: async () => appServer as never,
      probeCompatibility: async () => ({ mode: "full" }),
      desktopApprovalIpc,
      createClient: (() => ({
        request,
        im: { v1: { message: { create: messageCreate } } },
        cardkit: { v1: { card: { create: cardCreate }, cardElement: {} } },
      })) as never,
      createChannel: ((input: { handlers: { cardAction(action: { operatorOpenId: string; chatId: string; updateToken?: string; action: unknown }): Promise<void> } }) => {
        cardActionHandler = input.handlers.cardAction;
        return { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
      }) as never,
      createHistoryPoller: (() => ({ start: vi.fn(async () => undefined), close: vi.fn(async () => undefined) })) as never,
      startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({
        orchestrator: { onNotification: vi.fn(async () => undefined) },
        close: async () => { await input.onClose?.(); },
      })) as never,
    });

    expect(desktopApprovalIpc.snapshot).toHaveBeenCalledWith("thr-desktop");
    expect(appServer.readThread).not.toHaveBeenCalled();
    expect(cardCreate).toHaveBeenCalledOnce();
    const card = JSON.parse(cardCreate.mock.calls[0]?.[0].data.data as string) as { body: { elements: Array<{ actions?: Array<{ value: unknown }> }> } };
    const action = card.body.elements.flatMap(cardActions).find((button) => (button.value as { decision?: string }).decision === "allow-once")?.value;
    await cardActionHandler?.({ operatorOpenId: "ou-owner", chatId: "oc-desktop", updateToken: "token-redacted", action });

    expect(desktopApprovalIpc.respond).toHaveBeenCalledWith({
      ownerClientId: "desktop-owner",
      method: "thread-follower-command-approval-decision",
      params: { conversationId: "thr-desktop", requestId: 29, decision: "accept" },
    });
    expect(appServer.respondToApproval).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST",
      url: "open-apis/interactive/v1/card/update",
      data: expect.objectContaining({ token: "token-redacted", card: expect.objectContaining({ schema: "2.0" }) }),
    }));
    await bridge.close();
  });

  it("creates a fresh approval generation for each App Server start with the same request id", async () => {
    // Break caught: production composition reusing process-local JSON-RPC ids
    // across App Server restarts, suppressing the new card or letting the old
    // card answer the new connection.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-approval-generation-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/repo", cwd: "/repo" });
    seed.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    seed.close();

    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: "card-generation" } }));
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om-generation" } }));
    const cardActionUpdate = vi.fn(async () => ({ code: 0, data: {} }));
    const notificationHandlers: Array<(notification: unknown) => void> = [];
    const responseWriters = [vi.fn(), vi.fn()];
    let serverIndex = 0;
    const startAppServer = vi.fn(async () => {
      const index = serverIndex++;
      return {
        stop: vi.fn(),
        onNotification: vi.fn((handler: (notification: unknown) => void) => { notificationHandlers[index] = handler; return vi.fn(); }),
        respondToApproval: responseWriters[index],
      } as never;
    });
    let currentCardAction: ((action: { operatorOpenId: string; chatId: string; updateToken?: string; action: unknown }) => Promise<void>) | undefined;
    const createChannel = ((input: { handlers: { cardAction(action: { operatorOpenId: string; chatId: string; updateToken?: string; action: unknown }): Promise<void> } }) => {
      currentCardAction = input.handlers.cardAction;
      return { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
    }) as never;
    const generations = ["production-generation-old", "production-generation-new"];
    const createApprovalConnectionId = vi.fn(() => generations.shift() ?? "unexpected-generation");
    const common = {
      installationNonce: "0123456789abcdef0123456789abcdef", ownerOpenId: "ou-owner", botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
      startAppServer, createApprovalConnectionId, probeCompatibility: async () => ({ mode: "outbound-only" as const }),
      createClient: (() => ({ request: cardActionUpdate, im: { v1: { message: { create: messageCreate, reply: vi.fn() } } }, cardkit: { v1: { card: { create: cardCreate, update: vi.fn(), settings: vi.fn() }, cardElement: { content: vi.fn() } } } })) as never,
      createChannel,
      startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({ orchestrator: { onNotification: vi.fn(async () => undefined) }, close: async () => { await input.onClose?.(); } })) as never,
    };
    const notification = { id: "reused-id", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
    } };

    const first = await startProductionBridge(common);
    notificationHandlers[0]?.(notification);
    await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledOnce());
    const firstCard = JSON.parse(cardCreate.mock.calls[0]?.[0].data.data as string) as { body: { elements: Array<{ actions?: Array<{ value: Record<string, unknown> }> }> } };
    const staleAction = firstCard.body.elements.flatMap(cardActions).find((button) => button.value.decision === "allow-once")?.value;
    expect(JSON.stringify(staleAction)).not.toContain("production-generation-old");
    await first.close();

    const second = await startProductionBridge(common);
    const secondCardAction = currentCardAction;
    notificationHandlers[1]?.(notification);
    await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledTimes(2));
    const newCard = JSON.parse(cardCreate.mock.calls[1]?.[0].data.data as string) as { body: { elements: Array<{ actions?: Array<{ value: Record<string, unknown> }> }> } };
    const currentAction = newCard.body.elements.flatMap(cardActions).find((button) => button.value.decision === "allow-once")?.value;
    expect(JSON.stringify(currentAction)).not.toContain("production-generation-new");
    await secondCardAction?.({ operatorOpenId: "ou-owner", chatId: "oc-1", updateToken: "stale-action-token", action: staleAction });
    expect(responseWriters[1]).not.toHaveBeenCalled();
    expect(cardActionUpdate).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST",
      url: "open-apis/interactive/v1/card/update",
      data: expect.objectContaining({
        token: "stale-action-token",
        card: expect.objectContaining({
          header: expect.objectContaining({ title: { tag: "plain_text", content: "审批已结束" } }),
        }),
      }),
    }));
    await secondCardAction?.({ operatorOpenId: "ou-owner", chatId: "oc-1", action: currentAction });
    expect(responseWriters[1]).toHaveBeenCalledWith("reused-id", { decision: "accept" });
    expect(responseWriters[0]).not.toHaveBeenCalled();
    expect(createApprovalConnectionId).toHaveBeenCalledTimes(2);
    await second.close();

    const inspect = SyncStore.open(databasePath);
    const oldIntent = inspect.findApprovalIntent(staleAction?.requestId as string, approvalGenerationRef("production-generation-old"));
    const newIntent = inspect.findApprovalIntent(currentAction?.requestId as string, approvalGenerationRef("production-generation-new"));
    expect(oldIntent?.state).toBe("needs_confirmation");
    expect(newIntent?.state).toBe("completed");
    expect(JSON.stringify([oldIntent, newIntent])).not.toContain("production-generation-");
    inspect.close();
  });

  it("recovers only an explicitly disconnected approval generation after IPC ownership succeeds", async () => {
    // Break caught: recovery running before the process singleton is owned,
    // marking a current generation before revoking its response-written rows,
    // or deriving recovery authority from a newly generated connection id.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-approval-recovery-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const rawDisconnectedGeneration = "explicit-disconnected-generation";
    const generationRef = approvalGenerationRef(rawDisconnectedGeneration);
    const requestRef = `approval-request:${"a".repeat(64)}`;
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-recovery", chatId: "oc-recovery", projectKey: "/private/project", cwd: "/private/cwd" });
    seed.recordApprovalIntent({ requestRef, approvalGenerationRef: generationRef, payload: {}, createdAt: 1 });
    expect(seed.claimExactApprovalResponse({
      requestRef,
      approvalGenerationRef: generationRef,
      ownerToken: "response-owner",
      projectKey: "/private/project",
      projectRef: `project:${"b".repeat(64)}`,
      threadId: "thr-recovery",
      chatId: "oc-recovery",
      expectedMappingCwd: "/private/cwd",
      mappingCwdFingerprint: "c".repeat(64),
      operationFingerprint: "d".repeat(64),
      protocolMethod: "item/commandExecution/requestApproval",
      expiresAt: 1_000,
      now: 10,
    })).toEqual({ claimed: true });
    expect(seed.markExactApprovalResponseWritten(requestRef, generationRef, "response-owner", 20)).toBe(true);
    seed.close();

    const revoke = vi.spyOn(SyncStore.prototype, "revokeExactApprovalGeneration");
    const mark = vi.spyOn(SyncStore.prototype, "markPendingApprovalGenerationNeedsConfirmation");
    const appServer = { stop: vi.fn(), onNotification: vi.fn(() => vi.fn()) };
    let bridge: Awaited<ReturnType<typeof startProductionBridge>> | undefined;
    try {
      bridge = await startProductionBridge({
        installationNonce: "0123456789abcdef0123456789abcdef",
        ownerOpenId: "ou-owner",
        botOpenId: "ou-bot",
        credentials: { appId: "app-id", appSecret: "app-secret" },
        paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
        startAppServer: async () => appServer as never,
        createApprovalConnectionId: () => "current-connected-generation",
        recoverApprovalConnectionId: rawDisconnectedGeneration,
        probeCompatibility: async () => ({ mode: "outbound-only" }),
        createClient: (() => ({ im: {}, cardkit: {} })) as never,
        createChannel: (() => ({ connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) })) as never,
        startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => {
          expect(revoke).not.toHaveBeenCalled();
          expect(mark).not.toHaveBeenCalled();
          return { orchestrator: { onNotification: vi.fn(async () => undefined) }, close: async () => { await input.onClose?.(); } } as never;
        }),
      });

      expect(revoke).toHaveBeenCalledWith(generationRef, "disconnected_generation", expect.any(Number));
      expect(mark).toHaveBeenCalledWith(generationRef);
      expect(revoke.mock.invocationCallOrder[0]).toBeLessThan(mark.mock.invocationCallOrder[0] ?? 0);
      const inspect = SyncStore.open(databasePath);
      expect(inspect.findApprovalIntent(requestRef, generationRef)?.state).toBe("needs_confirmation");
      inspect.close();
    } finally {
      await bridge?.close();
      revoke.mockRestore();
      mark.mockRestore();
    }
  });

  it("gates new notifications and drains admitted append and finish handlers before App Server and Store", async () => {
    // Break caught: fire-and-forget App Server notifications outliving the
    // production resources used by ReplyStream append/finish.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-notification-drain-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/repo", cwd: "/repo" });
    seed.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    seed.close();

    const order: string[] = [];
    let releaseAppend!: () => void;
    const appendPending = new Promise<void>((resolve) => { releaseAppend = resolve; });
    let releaseFinish!: () => void;
    const finishPending = new Promise<void>((resolve) => { releaseFinish = resolve; });
    const cardCreate = vi.fn(async (input: { data?: { data?: string } }) => {
      if (input.data?.data?.includes("任务设置")) return { code: 0, data: { card_id: "card-task-settings" } };
      await appendPending;
      return { code: 230099, msg: "invalid card schema" };
    });
    const messageReply = vi.fn(async () => {
      await finishPending;
      order.push("notification-drain");
      return { code: 0, data: { message_id: "om-reply-1" } };
    });
    const client = {
      request: vi.fn(async () => ({ code: 0, data: { items: [], has_more: false } })),
      im: { v1: {
        message: { create: vi.fn(async () => ({ code: 0, data: { message_id: "om-task-settings" } })), reply: messageReply },
        chatTopNotice: { putTopNotice: vi.fn(async () => ({ code: 0, data: {} })) },
      } },
      cardkit: {
        v1: {
          card: { create: cardCreate, update: vi.fn(), settings: vi.fn() },
          cardElement: { content: vi.fn() },
        },
      },
    };
    let messageHandler: ((message: { eventId: string; messageId: string; chatId: string; senderOpenId: string; text: string; mentionedBot: boolean; createdAt: number; attachments: [] }) => Promise<void>) | undefined;
    let notificationHandler: ((notification: unknown) => void) | undefined;
    const warn = vi.fn();
    const unsubscribe = vi.fn(() => { order.push("unsubscribe"); });
    const appServer = {
      stop: vi.fn(() => { order.push("app-server"); }),
      onNotification: vi.fn((handler: (notification: unknown) => void) => {
        notificationHandler = handler;
        return unsubscribe;
      }),
      readThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      listThreads: vi.fn(async () => ({ data: [], nextCursor: null })),
      listModels: vi.fn(async () => ({ data: [{
        model: "gpt-default", displayName: "Default", isDefault: true, hidden: false,
        supportedReasoningEfforts: [], defaultReasoningEffort: "medium", serviceTiers: [], defaultServiceTier: null,
      }], nextCursor: null })),
      resumeThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      startTurn: vi.fn(async () => ({ turn: { id: "turn-1" } })),
      interruptTurn: vi.fn(async () => ({})),
    };
    const channel = {
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => { order.push("channel"); }),
    };
    const originalStoreClose = SyncStore.prototype.close;
    const storeClose = vi.spyOn(SyncStore.prototype, "close").mockImplementation(function (this: SyncStore) {
      order.push("store");
      originalStoreClose.call(this);
    });
    const onNotification = vi.spyOn(InboundRunner.prototype, "onNotification");
    let closing: Promise<void> | undefined;

    try {
      const bridge = await startProductionBridge({
        installationNonce: "0123456789abcdef0123456789abcdef",
        ownerOpenId: "ou-owner",
        botOpenId: "ou-bot",
        credentials: { appId: "app-id", appSecret: "app-secret" },
        notificationMode: "never",
        paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
        startAppServer: async () => appServer as never,
        uiDelivery: { send: vi.fn() }, // Exercise the bridge-owned streaming lifecycle.
        desktopApprovalIpc: { snapshot: async () => ({ ownerClientId: "test-owner", requests: [] }), respond: async () => undefined },
        probeCompatibility: async () => ({ mode: "full" }),
        createClient: (() => client) as never,
        createChannel: ((input: { handlers: { message(message: Parameters<NonNullable<typeof messageHandler>>[0]): Promise<void> } }) => {
          messageHandler = input.handlers.message;
          return channel;
        }) as never,
        startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({
          orchestrator: { onNotification: vi.fn(async () => undefined) },
          close: async () => {
            order.push("ipc/orchestrator");
            await input.onClose?.();
          },
        })) as never,
        warn,
      });
      await messageHandler?.({ eventId: "evt-1", messageId: "om-1", chatId: "oc-1", senderOpenId: "ou-owner", text: "run", mentionedBot: true, createdAt: 1, attachments: [] });
      await vi.waitFor(() => expect(appServer.startTurn).toHaveBeenCalledOnce());
      notificationHandler?.({ method: "item/agentMessage/delta", params: { threadId: "thr-1", turnId: "turn-1", delta: "partial" } });
      await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledTimes(2));
      notificationHandler?.({ method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-1" } } });
      closing = bridge.close();
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());

      expect(appServer.stop).not.toHaveBeenCalled();
      expect(storeClose).not.toHaveBeenCalled();
      expect(onNotification).toHaveBeenCalledTimes(2);
      notificationHandler?.({ method: "item/agentMessage/delta", params: { threadId: "thr-1", turnId: "turn-1", delta: "late" } });
      await Promise.resolve();
      expect(onNotification).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();

      releaseAppend();
      await vi.waitFor(() => expect(messageReply).toHaveBeenCalledOnce());
      expect(appServer.stop).not.toHaveBeenCalled();
      expect(storeClose).not.toHaveBeenCalled();
      releaseFinish();
      await closing;

      expect(order).toEqual(["ipc/orchestrator", "channel", "unsubscribe", "notification-drain", "app-server", "store"]);
      expect(appServer.stop).toHaveBeenCalledOnce();
      expect(storeClose).toHaveBeenCalledOnce();
    } finally {
      releaseAppend();
      releaseFinish();
      if (closing !== undefined) await Promise.allSettled([closing]);
      onNotification.mockRestore();
      storeClose.mockRestore();
    }
  });

  it("observes and aggregates a rejected notification handler while continuing production cleanup", async () => {
    // Break caught: a rejected fire-and-forget notification becoming detached
    // from shutdown or preventing App Server/Store cleanup.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-notification-reject-"));
    directories.push(root);
    const databasePath = path.join(root, "sync.sqlite");
    const seed = SyncStore.open(databasePath);
    seed.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/repo", cwd: "/repo" });
    seed.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    seed.close();

    const order: string[] = [];
    const handlerError = new Error("notification append failed");
    let rejectAppend!: () => void;
    const appendPending = new Promise<void>((resolve) => { rejectAppend = resolve; });
    const cardCreate = vi.fn(async (input: { data?: { data?: string } }) => {
      if (input.data?.data?.includes("任务设置")) return { code: 0, data: { card_id: "card-task-settings" } };
      await appendPending;
      order.push("notification-reject");
      throw handlerError;
    });
    const client = {
      im: { v1: {
        message: { create: vi.fn(async () => ({ code: 0, data: { message_id: "om-task-settings" } })), reply: vi.fn() },
        chatTopNotice: { putTopNotice: vi.fn(async () => ({ code: 0, data: {} })) },
      } },
      cardkit: {
        v1: {
          card: { create: cardCreate, update: vi.fn(), settings: vi.fn() },
          cardElement: { content: vi.fn() },
        },
      },
    };
    let messageHandler: ((message: { eventId: string; messageId: string; chatId: string; senderOpenId: string; text: string; mentionedBot: boolean; createdAt: number; attachments: [] }) => Promise<void>) | undefined;
    let notificationHandler: ((notification: unknown) => void) | undefined;
    const warn = vi.fn();
    const unsubscribe = vi.fn(() => { order.push("unsubscribe"); });
    const appServer = {
      stop: vi.fn(() => { order.push("app-server"); }),
      onNotification: vi.fn((handler: (notification: unknown) => void) => {
        notificationHandler = handler;
        return unsubscribe;
      }),
      readThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      listThreads: vi.fn(async () => ({ data: [], nextCursor: null })),
      listModels: vi.fn(async () => ({ data: [{
        model: "gpt-default", displayName: "Default", isDefault: true, hidden: false,
        supportedReasoningEfforts: [], defaultReasoningEffort: "medium", serviceTiers: [], defaultServiceTier: null,
      }], nextCursor: null })),
      resumeThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      startTurn: vi.fn(async () => ({ turn: { id: "turn-1" } })),
      interruptTurn: vi.fn(async () => ({})),
    };
    const channel = {
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => { order.push("channel"); }),
    };
    const originalStoreClose = SyncStore.prototype.close;
    const storeClose = vi.spyOn(SyncStore.prototype, "close").mockImplementation(function (this: SyncStore) {
      order.push("store");
      originalStoreClose.call(this);
    });
    let closing: Promise<void> | undefined;

    try {
      const bridge = await startProductionBridge({
        installationNonce: "0123456789abcdef0123456789abcdef",
        ownerOpenId: "ou-owner",
        botOpenId: "ou-bot",
        credentials: { appId: "app-id", appSecret: "app-secret" },
        paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
        startAppServer: async () => appServer as never,
        uiDelivery: { send: vi.fn() }, // Exercise the bridge-owned streaming lifecycle.
        desktopApprovalIpc: { snapshot: async () => ({ ownerClientId: "test-owner", requests: [] }), respond: async () => undefined },
        probeCompatibility: async () => ({ mode: "full" }),
        createClient: (() => client) as never,
        createChannel: ((input: { handlers: { message(message: Parameters<NonNullable<typeof messageHandler>>[0]): Promise<void> } }) => {
          messageHandler = input.handlers.message;
          return channel;
        }) as never,
        startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({
          orchestrator: { onNotification: vi.fn(async () => undefined) },
          close: async () => {
            order.push("ipc/orchestrator");
            await input.onClose?.();
          },
        })) as never,
        warn,
      });
      await messageHandler?.({ eventId: "evt-1", messageId: "om-1", chatId: "oc-1", senderOpenId: "ou-owner", text: "run", mentionedBot: true, createdAt: 1, attachments: [] });
      await vi.waitFor(() => expect(appServer.startTurn).toHaveBeenCalledOnce());
      notificationHandler?.({ method: "item/agentMessage/delta", params: { threadId: "thr-1", turnId: "turn-1", delta: "partial" } });
      await vi.waitFor(() => expect(cardCreate).toHaveBeenCalledTimes(2));

      closing = bridge.close();
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
      rejectAppend();
      const closeError = await closing.then(() => null, (error: unknown) => error);

      expect(closeError).toBeInstanceOf(AggregateError);
      expect(aggregateLeaves(closeError)).toContain(handlerError);
      expect(order).toEqual(["ipc/orchestrator", "channel", "unsubscribe", "notification-reject", "app-server", "store"]);
      expect(warn).toHaveBeenCalledWith("Feishu inbound notification handling failed");
      expect(appServer.stop).toHaveBeenCalledOnce();
      expect(storeClose).toHaveBeenCalledOnce();
    } finally {
      rejectAppend();
      if (closing !== undefined) await Promise.allSettled([closing]);
      storeClose.mockRestore();
    }
  });

  it("preserves the startup error while aggregating ordered cleanup failures", async () => {
    // Break caught: cleanup rejection replacing the original startup failure,
    // or a bridge-close rejection being silently discarded.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-startup-cleanup-"));
    directories.push(root);
    const order: string[] = [];
    const startupError = new Error("channel connect failed");
    const bridgeCloseError = new Error("bridge close failed");
    const channelCloseError = new Error("channel close failed");
    const originalStoreClose = SyncStore.prototype.close;
    const storeClose = vi.spyOn(SyncStore.prototype, "close").mockImplementation(function (this: SyncStore) {
      order.push("store");
      originalStoreClose.call(this);
    });
    const unsubscribe = vi.fn(() => { order.push("unsubscribe"); });
    const appServer = {
      stop: vi.fn(() => { order.push("app-server"); }),
      onNotification: vi.fn(() => unsubscribe),
    };
    const channel = {
      connect: vi.fn(async () => {
        order.push("connect");
        throw startupError;
      }),
      close: vi.fn(async () => {
        order.push("channel");
        throw channelCloseError;
      }),
    };

    try {
      const error = await startProductionBridge({
        installationNonce: "0123456789abcdef0123456789abcdef",
        ownerOpenId: "ou-owner",
        botOpenId: "ou-bot",
        credentials: { appId: "app-id", appSecret: "app-secret" },
        paths: {
          applicationSupportDirectory: root,
          databasePath: path.join(root, "sync.sqlite"),
          runDirectory: root,
        },
        startAppServer: async () => appServer as never,
        probeCompatibility: async () => ({ mode: "outbound-only" }),
        createClient: (() => ({ im: {}, cardkit: {} })) as never,
        createChannel: (() => channel) as never,
        startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({
          orchestrator: { onNotification: vi.fn(async () => undefined) },
          close: async () => {
            order.push("ipc/orchestrator");
            await Promise.allSettled([Promise.resolve().then(() => input.onClose?.())]);
            throw bridgeCloseError;
          },
        })) as never,
      }).then(() => null, (reason: unknown) => reason);

      expect(error).toBeInstanceOf(AggregateError);
      expect(aggregateLeaves(error)).toEqual(expect.arrayContaining([startupError, bridgeCloseError, channelCloseError]));
      expect(order).toEqual(["connect", "ipc/orchestrator", "channel", "unsubscribe", "app-server", "store"]);
      expect(storeClose).toHaveBeenCalledOnce();
    } finally {
      storeClose.mockRestore();
    }
  });

  it("drains the bridge and channel before unsubscribe while continuing cleanup after channel close rejects", async () => {
    // Break caught: unsubscribing App Server notifications before admitted
    // Channel callbacks finish, or skipping later cleanup after Channel fails.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-close-order-"));
    directories.push(root);
    const order: string[] = [];
    const channelError = new Error("channel close failed");
    const originalStoreClose = SyncStore.prototype.close;
    const storeClose = vi.spyOn(SyncStore.prototype, "close").mockImplementation(function (this: SyncStore) {
      order.push("store");
      originalStoreClose.call(this);
    });
    const unsubscribe = vi.fn(() => { order.push("unsubscribe"); });
    const appServer = {
      stop: vi.fn(() => { order.push("app-server"); }),
      onNotification: vi.fn(() => unsubscribe),
    };
    const channel = {
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => {
        order.push("channel");
        throw channelError;
      }),
    };

    try {
      const bridge = await startProductionBridge({
        installationNonce: "0123456789abcdef0123456789abcdef",
        ownerOpenId: "ou-owner",
        botOpenId: "ou-bot",
        credentials: { appId: "app-id", appSecret: "app-secret" },
        paths: {
          applicationSupportDirectory: root,
          databasePath: path.join(root, "sync.sqlite"),
          runDirectory: root,
        },
        startAppServer: async () => appServer as never,
        probeCompatibility: async () => ({ mode: "outbound-only" }),
        createClient: (() => ({ im: {}, cardkit: {} })) as never,
        createChannel: (() => channel) as never,
        startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({
          orchestrator: { onNotification: vi.fn(async () => undefined) },
          close: async () => {
            order.push("ipc/orchestrator");
            await input.onClose?.();
          },
        })) as never,
      });

      await expect(bridge.close()).rejects.toBeInstanceOf(AggregateError);
      expect(order).toEqual(["ipc/orchestrator", "channel", "unsubscribe", "app-server", "store"]);
      expect(channel.close).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(appServer.stop).toHaveBeenCalledOnce();
      expect(storeClose).toHaveBeenCalledOnce();
    } finally {
      storeClose.mockRestore();
    }
  });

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
    let cardActionHandler: ((action: { chatId: string; updateToken?: string; action: unknown }) => Promise<void>) | undefined;
    const interactionUpdate = vi.fn(async () => ({ code: 0, data: {} }));
    const channel = { connect: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
    const unsubscribe = vi.fn();
    let notificationHandler: ((notification: unknown) => void) | undefined;
    const appServer = {
      stop: vi.fn(),
      onNotification: vi.fn((handler: (notification: unknown) => void) => { notificationHandler = handler; return unsubscribe; }),
      readThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", name: null, preview: "", source: "vscode", status: { type: "idle" } } })),
      listThreads: vi.fn(async () => ({ data: [], nextCursor: null })),
      listModels: vi.fn(async () => ({ data: [{
        model: "gpt-default", displayName: "Default", isDefault: true, hidden: false,
        supportedReasoningEfforts: [], defaultReasoningEffort: "medium", serviceTiers: [], defaultServiceTier: null,
      }], nextCursor: null })),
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
    const desktopNotification = vi.fn(async () => undefined);
    const uiDelivery = {
      send: vi.fn(async () => ({ status: "accepted" as const })),
      interrupt: vi.fn(async () => ({ status: "interrupted" as const, turnId: "turn-pc" })),
    };
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef", ownerOpenId: "ou-owner", botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: root },
      startAppServer: async () => appServer as never,
      probeCompatibility: async () => ({ mode: "full" }),
      createClient: (() => ({
        request: interactionUpdate,
        im: { v1: {
          message: {
            create: vi.fn(async () => ({ code: 0, data: { message_id: "om-task-settings" } })),
            reply: vi.fn(async () => ({ code: 0, data: { message_id: "om-reply" } })),
          },
          chatTopNotice: { putTopNotice: vi.fn(async () => ({ code: 0, data: {} })) },
        } },
        cardkit: { v1: {
          card: {
            create: vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } })),
            update: vi.fn(async () => ({ code: 0, data: {} })),
            settings: vi.fn(async () => ({ code: 0, data: {} })),
          },
          cardElement: { content: vi.fn(async () => ({ code: 0, data: {} })) },
        } },
      })) as never,
      createChannel: createChannel as never,
      startBridge: vi.fn(async (input: { onClose?(): Promise<void> | void }) => ({ orchestrator: { onNotification: desktopNotification }, close: async () => { await bridgeClose(); await input.onClose?.(); } })) as never,
      uiDelivery,
    });

    expect(channel.connect).toHaveBeenCalledOnce();
    expect(appServer.onNotification).toHaveBeenCalledOnce();
    const started = {
      method: "turn/started",
      params: { threadId: "thr-1", turn: { id: "turn-pc", items: [], status: "inProgress" } },
    };
    notificationHandler?.(started);
    await vi.waitFor(() => expect(desktopNotification).toHaveBeenCalledWith(started));
    const peerStore = SyncStore.open(path.join(root, "sync.sqlite"));
    peerStore.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/repo", cwd: "/repo" });
    peerStore.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    peerStore.close();
    await cardActionHandler?.({ chatId: "oc-1", updateToken: "stop-interaction-token", action: { action: "stop", turnId: "turn-pc" } });
    expect(uiDelivery.interrupt).toHaveBeenCalledWith("thr-1", "turn-pc");
    expect(desktopNotification).toHaveBeenCalledWith({
      method: "turn/completed",
      params: {
        threadId: "thr-1",
        turn: { id: "turn-pc", status: "interrupted", error: null },
      },
    });
    expect(interactionUpdate).toHaveBeenCalledWith({
      method: "POST", url: "open-apis/interactive/v1/card/update",
      data: { token: "stop-interaction-token", card: expect.objectContaining({
        config: expect.objectContaining({ streaming_mode: false }),
        header: { template: "red", title: { tag: "plain_text", content: "执行已中断" } },
      }) },
    });
    await messageHandler?.({ eventId: "evt-1", messageId: "om-1", chatId: "oc-1", senderOpenId: "ou-owner", text: "run", mentionedBot: true, createdAt: 1, attachments: [] });
    await vi.waitFor(() => expect(appServer.startTurn).toHaveBeenCalledOnce());
    // Task 6 forwards normalizeCardAction(...).action.value verbatim.
    await cardActionHandler?.({ chatId: "oc-1", action: { action: "stop", turnId: "turn-1" } });
    await cardActionHandler?.({ chatId: "oc-1", action: { action: "stop", turnId: "old-turn" } });
    expect(appServer.interruptTurn).toHaveBeenCalledTimes(1);
    expect(appServer.interruptTurn).toHaveBeenCalledWith("thr-1", "turn-1");
    expect(uiDelivery.interrupt).toHaveBeenCalledTimes(1);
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
