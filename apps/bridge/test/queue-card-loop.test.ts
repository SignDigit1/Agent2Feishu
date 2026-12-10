import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SyncStore } from "@codex-feishu/core/store";
import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import { makeThread } from "../../../packages/codex/test/fake-jsonl-process.js";
import { startProductionBridge } from "../src/main.js";
import { DesktopOutboundOrchestrator } from "../src/orchestrator.js";

describe("production queued reply card lifecycle", () => {
  it.each([false, true])("closes a long queued task on one card, including an older missed conclusion: %s", async olderConclusion => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-queue-loop-"));
    const databasePath = path.join(root, "sync.sqlite");
    const peer = SyncStore.open(databasePath);
    peer.bindThreadChat({ threadId: "thr-loop", chatId: "oc-loop", projectKey: "/repo", cwd: "/repo" });
    peer.saveProjectPolicy({ projectKey: "/repo", accessMode: "workspace-write" });
    let receive!: (message: InboundFeishuMessage) => Promise<void>;
    const timestamp = Math.floor(Date.now() / 1_000);
    const metadata = { ...makeThread({ id: "thr-loop", updatedAt: timestamp, cwd: "/repo" }), historyMode: "paginated" };
    const turn = { id: "turn-loop", status: "interrupted", startedAt: timestamp - 2 * 60 * 60, completedAt: null as number | null,
      items: [] as Array<Record<string, unknown>> };
    const appServer = {
      stop: vi.fn(), onNotification: vi.fn(() => vi.fn()),
      readThread: vi.fn(async () => ({ thread: metadata })),
      listThreads: vi.fn(async () => ({ data: [metadata], nextCursor: null })),
      listModels: vi.fn(async () => ({ data: [], nextCursor: null })),
      listTurns: vi.fn(async () => ({ data: turn.items.length ? [turn] : [], nextCursor: null })),
      listItems: vi.fn(async () => ({ data: turn.items.map(item => ({ item })), nextCursor: null })),
      addToThreadQueue: vi.fn(async (input: { clientUserMessageId: string }) => ({ queuedSubmission: { id: "q-loop", clientUserMessageId: input.clientUserMessageId } })),
      resumeThread: vi.fn(), startTurn: vi.fn(), interruptTurn: vi.fn(),
    };
    let cardNumber = 0;
    const cardCreate = vi.fn(async () => ({ code: 0, data: { card_id: `card-${++cardNumber}` } }));
    const cardUpdate = vi.fn(async () => ({ code: 0, data: {} }));
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om-loop-card" } }));
    const wakeDesktopThread = vi.fn(async () => undefined);
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef", ownerOpenId: "ou-owner", botOpenId: "ou-bot",
      credentials: { appId: "app", appSecret: "secret" }, notificationMode: "never",
      paths: { applicationSupportDirectory: root, databasePath, runDirectory: root },
      startAppServer: async () => appServer as never, probeCompatibility: async () => ({ mode: "full" }),
      projectNames: { refresh: async () => false, nameForThread: () => null, listProjects: () => [] },
      wakeDesktopThread,
      desktopApprovalIpc: { snapshot: async () => ({ ownerClientId: "owner", requests: [] }), respond: async () => undefined },
      createClient: (() => ({
        im: { v1: { message: { reply,
          create: vi.fn(async () => ({ code: 0, data: { message_id: "om-settings" } })),
          get: vi.fn(async () => ({ code: 0, data: { items: [{ message_id: "om-settings" }] } })),
          patch: vi.fn(async () => ({ code: 0 })),
        }, pin: { create: vi.fn(async () => ({ code: 0 })) }, messageResource: {} } },
        cardkit: { v1: { card: { create: cardCreate, update: cardUpdate }, cardElement: { content: vi.fn(async () => ({ code: 0 })) } } },
      })) as never,
      createChannel: ((input: { handlers: { message: typeof receive } }) => {
        receive = input.handlers.message;
        return { connect: async () => undefined, close: async () => undefined };
      }) as never,
      createHistoryPoller: () => ({ start: async () => undefined, close: async () => undefined }),
      // Keep the production orchestrator and its real SQLite/card path. Only
      // OS IPC/timers and the external Codex/Feishu services are isolated.
      startBridge: async input => {
        const orchestrator = new DesktopOutboundOrchestrator(input);
        return { orchestrator, close: async () => { await orchestrator.close(); await input.onClose?.(); } };
      }, warn: vi.fn(),
    });
    try {
      await receive({ eventId: "evt-loop", messageId: "om-loop", chatId: "oc-loop", senderOpenId: "ou-owner",
        text: "引用和当前输入", mentionedBot: false, createdAt: Date.now(), attachments: [] });
      await vi.waitFor(() => expect(wakeDesktopThread).toHaveBeenCalledOnce());
      const queued = peer.findReplyCardDeliveries("feishu:om-loop")[0]!;
      expect(queued.streamState).toBe("queued");
      expect(JSON.parse(cardCreate.mock.calls.at(-1)![0].data.data).header.title.content).toBe("Codex 已排队");

      turn.items = [{ type: "userMessage", id: "user-loop", clientId: "feishu:om-loop", content: [{ type: "text", text: "引用和当前输入" }] }];
      await bridge.orchestrator.reconcileExistingTaskReplies();
      const waiting = peer.findReplyCardDeliveries(turn.id)[0]!;
      expect(waiting).toMatchObject({ messageId: queued.messageId, cardId: queued.cardId, streamState: "waiting-result" });
      expect(peer.findReplyCardDeliveries("feishu:om-loop")).toEqual([]);
      expect(JSON.parse(cardUpdate.mock.calls.at(-1)![0].data.card.data).header.title.content).toBe("Codex 等待结果");
      expect(reply).toHaveBeenCalledOnce();
      expect(appServer.resumeThread).not.toHaveBeenCalled();
      expect(appServer.startTurn).not.toHaveBeenCalled();

      await bridge.orchestrator.onNotification({ method: "turn/started", params: { threadId: "thr-loop", turn: { ...turn, status: "inProgress" } } });
      expect(JSON.parse(cardUpdate.mock.calls.at(-1)![0].data.card.data).header.title.content).toBe("Codex 正在处理");
      await bridge.orchestrator.reconcileExistingTaskReplies();
      expect(peer.findReplyCardDeliveries(turn.id)[0]?.streamState).toBe("processing");
      expect(reply).toHaveBeenCalledOnce();

      turn.status = "completed";
      turn.completedAt = olderConclusion ? timestamp - 60 * 60 - 1 : timestamp + 1;
      // updatedAt is second-granularity. Completion in the same second must
      // still be read after a nonterminal interrupted/null snapshot.
      turn.items.push({ type: "agentMessage", id: "answer-loop", phase: "final_answer", text: "已处理完成的结论" });
      await bridge.orchestrator.reconcileExistingTaskReplies();
      await bridge.orchestrator.reconcileExistingTaskReplies();
      expect(peer.findReplyCardDeliveries(turn.id)).toEqual([expect.objectContaining({ messageId: queued.messageId, cardId: queued.cardId, streamState: "completed" })]);
      expect(peer.findOutboundIntent("desktop-reply:thr-loop:turn-loop")?.state).toBe("completed");
      expect(reply).toHaveBeenCalledOnce();
      const final = JSON.parse(cardUpdate.mock.calls.at(-1)![0].data.card.data);
      expect(final.header.title.content).toBe("Codex 回复");
      expect(JSON.stringify(final)).toContain("已处理完成的结论");
      expect(final.config.streaming_mode).toBe(false);

      const updates = cardUpdate.mock.calls.length;
      await bridge.orchestrator.onNotification({ method: "turn/started", params: { threadId: "thr-loop", turn: { ...turn, status: "inProgress" } } });
      expect(cardUpdate).toHaveBeenCalledTimes(updates);
      expect(peer.findReplyCardDeliveries(turn.id)[0]?.streamState).toBe("completed");
    } finally {
      await bridge.close();
      peer.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);
});
