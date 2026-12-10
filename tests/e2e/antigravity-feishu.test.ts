import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  normalizeAntigravityHookInput,
  renderAntigravityHookResponse,
} from "../../packages/antigravity/src/hook-event.js";
import { sendAntigravityHookWithin } from "../../apps/antigravity-hook-client/src/main.js";
import { startAntigravityBridge } from "../../apps/bridge/src/antigravity-main.js";
import {
  ANTIGRAVITY_KEYCHAIN_SERVICES,
  ANTIGRAVITY_LAUNCH_AGENT_LABEL,
  antigravityHookSocketPath,
  antigravityRuntimePaths,
  rebindChainedConversationInStore,
} from "../../apps/bridge/src/antigravity-runtime.js";
import { KEYCHAIN_SERVICES } from "../../apps/bridge/src/credentials.js";
import { bridgeRuntimePaths } from "../../apps/bridge/src/runtime-paths.js";
import type { InboundFeishuMessage } from "../../packages/core/src/contracts.js";
import { SyncStore } from "../../packages/core/src/store/store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ag-feishu-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Antigravity Feishu Sync isolation & end-to-end flow", () => {
  it("keeps runtime paths, Keychain services, LaunchAgent label, and plugin manifest isolated from Codex", async () => {
    const fakeHome = "/tmp/fake-home";
    const codexPaths = bridgeRuntimePaths(fakeHome, "darwin");
    const agPaths = antigravityRuntimePaths(fakeHome, "darwin");

    expect(agPaths.applicationSupportDirectory).not.toBe(codexPaths.applicationSupportDirectory);
    expect(agPaths.databasePath).not.toBe(codexPaths.databasePath);
    expect(agPaths.runDirectory).not.toBe(codexPaths.runDirectory);
    expect(ANTIGRAVITY_LAUNCH_AGENT_LABEL).not.toContain("codex");

    for (const [key, service] of Object.entries(ANTIGRAVITY_KEYCHAIN_SERVICES)) {
      expect(service).not.toBe(KEYCHAIN_SERVICES[key as keyof typeof KEYCHAIN_SERVICES]);
      expect(service.startsWith("com.antigravity-feishu-sync.")).toBe(true);
    }

    const pluginRoot = path.resolve(process.cwd(), "plugins/antigravity-feishu-sync");
    const pluginJson = JSON.parse(await readFile(path.join(pluginRoot, "plugin.json"), "utf8")) as Record<string, unknown>;
    const hooksJson = JSON.parse(await readFile(path.join(pluginRoot, "hooks.json"), "utf8")) as Record<string, unknown>;

    expect(pluginJson.name).toBe("antigravity-feishu-sync");
    expect(hooksJson).toHaveProperty("antigravity-feishu-sync");
    const hookSpec = hooksJson["antigravity-feishu-sync"] as Record<string, unknown>;
    expect(Array.isArray(hookSpec.SessionStart)).toBe(true);
    expect(Array.isArray(hookSpec.PreInvocation)).toBe(true);
    expect(Array.isArray(hookSpec.PostToolUse)).toBe(true);
    expect(Array.isArray(hookSpec.Stop)).toBe(true);
  });

  it("rebinds Feishu chat mapping to chained desktop conversation in SyncStore", async () => {
    const dir = await makeTempDir();
    const store = SyncStore.open(path.join(dir, "sync.sqlite"));
    try {
      store.bindThreadChat({
        threadId: "conv-1",
        chatId: "oc_group_1",
        projectKey: "proj-alpha",
        cwd: "/repo/alpha",
        expectedName: "Alpha Task",
      });

      const rebound = rebindChainedConversationInStore(store, {
        previousConversationId: "conv-1",
        newConversationId: "conv-2",
        conversationGroupId: "feishu-chain-conv-1",
        projectId: "proj-alpha",
        title: "Alpha Task",
      });

      expect(rebound).toEqual({ chatId: "oc_group_1" });
      expect(store.findActiveThreadByChatId("oc_group_1")?.threadId).toBe("conv-2");
      expect(store.findThreadChatMapping("conv-1")?.state).toBe("inactive");
      expect(store.findThreadChatMapping("conv-2")?.state).toBe("active");
    } finally {
      store.close();
    }
  });

  it("syncs Antigravity hooks to Feishu and wakes an idle desktop conversation from Feishu", async () => {
    const dir = await makeTempDir();
    const paths = {
      applicationSupportDirectory: path.join(dir, "app-support"),
      databasePath: path.join(dir, "app-support", "sync.sqlite"),
      runDirectory: path.join(dir, "run"),
    };
    const transcriptPath = path.join(dir, "transcript.jsonl");
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n检查接口状态\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "接口状态全部正常。" }),
      ].join("\n"),
    );

    const createdConversations: Array<Record<string, unknown>> = [];
    const lsServer = http.createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const method = req.url?.split("/").pop() ?? "";
        res.setHeader("Content-Type", "application/json");
        if (method === "GetConversation") {
          res.end(
            JSON.stringify({
              id: body.conversationId,
              metadata: { projectId: "proj-demo" },
              annotations: { title: "接口巡检" },
              state: { summary: "接口巡检", runState: "RUN_STATE_IDLE" },
            }),
          );
          return;
        }
        if (method === "ListConversations") {
          res.end(JSON.stringify({ conversations: [] }));
          return;
        }
        if (method === "CreateConversation") {
          createdConversations.push(body);
          res.end(
            JSON.stringify({
              conversation: {
                id: "conv-woken-2",
                metadata: { projectId: body.projectId },
                annotations: { title: body.title },
                state: { summary: body.title, runState: "RUN_STATE_RUNNING" },
              },
            }),
          );
          return;
        }
        if (method === "UpdateConversation") {
          res.end(JSON.stringify({ id: body.conversationId, annotations: body.annotations }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      } catch {
        res.statusCode = 500;
        res.end("{}");
      }
    });

    await new Promise<void>((resolve) => lsServer.listen(0, "127.0.0.1", resolve));
    const lsAddress = lsServer.address();
    if (!lsAddress || typeof lsAddress === "string") throw new Error("Failed to bind mock LS");

    const sentMessages: Array<{ receiveId: string; msgType: string; content: string }> = [];
    let onInboundMessage: ((msg: InboundFeishuMessage) => Promise<void>) | undefined;
    let onCardAction:
      | ((action: {
          eventId: string;
          chatId: string;
          messageId: string;
          operatorOpenId: string;
          action: unknown;
          createdAt: number;
        }) => Promise<void>)
      | undefined;

    const chatState: Record<string, unknown> = { name: "接口巡检", description: "", avatar: "" };
    const chatApi = {
      create: async () => ({ code: 0, data: { chat_id: "oc_ag_chat_1" } }),
      search: async () => ({ code: 0, data: { items: [] } }),
      update: async (input?: { data?: Record<string, unknown> }) => {
        if (input?.data) Object.assign(chatState, input.data);
        return { code: 0, data: {} };
      },
      get: async () => ({ code: 0, data: { ...chatState } }),
    };
    const imageApi = {
      create: async () => ({ code: 0, data: { image_key: "img_1" }, image_key: "img_1" }),
    };
    const messageApi = {
      create: async (input: { data: { receive_id: string; msg_type: string; content: string } }) => {
        sentMessages.push({
          receiveId: input.data.receive_id,
          msgType: input.data.msg_type,
          content: input.data.content,
        });
        return { code: 0, data: { message_id: `om_${sentMessages.length}` } };
      },
      reply: async (input: { data: { msg_type: string; content: string } }) => {
        sentMessages.push({
          receiveId: "reply",
          msgType: input.data.msg_type,
          content: input.data.content,
        });
        return { code: 0, data: { message_id: `om_${sentMessages.length}` } };
      },
      patch: async () => ({ code: 0, data: {} }),
      get: async () => ({ code: 0, data: { items: [] } }),
    };
    const fakeFeishuClient = {
      im: {
        chat: chatApi,
        image: imageApi,
        v1: {
          chat: chatApi,
          image: imageApi,
          message: messageApi,
          messageResource: {
            get: async () => ({}),
          },
        },
      },
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 0, data: { card_id: "card_1" } }),
            update: async () => ({ code: 0, data: {} }),
            settings: async () => ({ code: 0, data: {} }),
          },
          cardElement: {
            content: async () => ({ code: 0, data: {} }),
          },
        },
      },
      request: async () => ({ code: 0, data: {} }),
    } as unknown as Parameters<typeof startAntigravityBridge>[0]["createClient"] extends (
      ...args: never[]
    ) => infer R
      ? R
      : never;

    const nonce = "test-antigravity-nonce";
    const running = await startAntigravityBridge({
      installationNonce: nonce,
      ownerOpenId: "ou_owner_1",
      botOpenId: "ou_ag_bot_2",
      credentials: { appId: "cli_ag_bot_2", appSecret: "sec_ag_bot_2" },
      paths,
      endpoint: { lsAddress: `127.0.0.1:${lsAddress.port}`, csrfToken: "csrf-e2e" },
      createClient: () => fakeFeishuClient,
      createChannel: (input) => {
        onInboundMessage = input.handlers.message;
        onCardAction = input.handlers.cardAction;
        return {
          connect: async () => undefined,
          close: async () => undefined,
        };
      },
    });

    try {
      const connection = {
        socketPath: antigravityHookSocketPath(paths),
        installationNonce: nonce,
      };

      const pre = await normalizeAntigravityHookInput({
        conversationId: "conv-ag-1",
        hookEventName: "PreInvocation",
        cwd: "/repo/demo",
        modelName: "flash",
        lastUserInput: "检查接口状态",
        invocationNum: 0,
        initialNumSteps: 1,
        transcriptPath,
      });
      expect(pre.envelope).not.toBeNull();
      await sendAntigravityHookWithin(1_500, pre.envelope!, connection);

      const stop = await normalizeAntigravityHookInput({
        conversationId: "conv-ag-1",
        hookEventName: "Stop",
        cwd: "/repo/demo",
        modelName: "flash",
        lastUserInput: "检查接口状态",
        executionNum: 1,
        transcriptPath,
      });
      const stopIpc = await sendAntigravityHookWithin(1_500, stop.envelope!, connection);
      expect(renderAntigravityHookResponse("Stop", stopIpc.continuationPrompt)).toEqual({});

      // Outbound hook should have created a Feishu group and emitted the reply.
      expect(sentMessages.length).toBeGreaterThan(0);

      // Now simulate an inbound Feishu follow-up while the desktop conversation is idle:
      // 1) Plain text sends an interactive continue/cancel card and does NOT auto-spawn a session.
      expect(onInboundMessage).toBeDefined();
      expect(onCardAction).toBeDefined();
      await onInboundMessage!({
        eventId: "evt-idle-plain-1",
        messageId: "om_user_plain_1",
        chatId: "oc_ag_chat_1",
        senderOpenId: "ou_owner_1",
        text: "再帮我顺便检查一下日志",
        mentionedBot: true,
        createdAt: Date.now(),
        attachments: [],
      });
      expect(createdConversations).toHaveLength(0);

      const cardReply = sentMessages.find((m) => m.msgType === "interactive" && m.content.includes("antigravity-continue"));
      expect(cardReply).toBeDefined();
      const requestIdMatch = cardReply!.content.match(/"requestId":"([^"]+)"/);
      expect(requestIdMatch?.[1]).toBeTruthy();

      // 2) Clicking the "续接执行" button returns a synchronous Feishu card replacement + toast
      //    and creates one chained desktop conversation.
      const cardResponse = await onCardAction!({
        eventId: "evt-card-click-1",
        chatId: "oc_ag_chat_1",
        messageId: "om_card_1",
        operatorOpenId: "ou_owner_1",
        action: { action: "antigravity-continue", requestId: requestIdMatch![1] },
        createdAt: Date.now(),
      });
      expect(cardResponse).toMatchObject({
        toast: { type: "success" },
        card: {
          type: "raw",
          data: {
            schema: "2.0",
            header: { template: "green" },
          },
        },
      });

      await vi.waitFor(() => {
        expect(createdConversations).toHaveLength(1);
      });
      const promptItems = createdConversations[0]?.prompt as Array<{ text: string }>;
      expect(promptItems[0]?.text).toContain("再帮我顺便检查一下日志");
    } finally {
      await running.close();
      lsServer.closeAllConnections();
      await new Promise<void>((resolve) => lsServer.close(() => resolve()));
    }
  }, 15_000);
});
