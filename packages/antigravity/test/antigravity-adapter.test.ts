import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AntigravityConversationClient } from "../src/conversation-service.js";
import {
  normalizeAntigravityHookInput,
  renderAntigravityHookResponse,
} from "../src/hook-event.js";
import { AntigravityInboundAdapter, type ConversationChainedEvent } from "../src/inbound-adapter.js";
import { sendMessageViaSidecar } from "../src/sidecar-client.js";
import {
  buildContinuationSummary,
  extractLastAssistantMessage,
  extractTurnsFromTranscript,
  stripUserRequestEnvelope,
} from "../src/transcript.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ag-feishu-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("transcript parsing", () => {
  it("strips USER_REQUEST envelope and resolves truncated content from transcript_full.jsonl", async () => {
    const dir = await makeTempDir();
    const compactPath = path.join(dir, "transcript.jsonl");
    const fullPath = path.join(dir, "transcript_full.jsonl");

    await writeFile(
      compactPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-09T10:00:00Z",
          content: "<USER_REQUEST>\n帮我检查构建状态\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-09T10:00:02Z",
          content: "正在检查...",
          tool_calls: [{ name: "run_command", args: { CommandLine: "pnpm test" } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-09T10:00:05Z",
          content: "构建已通过（截断前缀）",
          truncated_fields: ["content"],
        }),
      ].join("\n"),
    );

    await writeFile(
      fullPath,
      [
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-09T10:00:05Z",
          content: "构建已通过，全部 42 项测试成功，无类型错误。",
        }),
      ].join("\n"),
    );

    expect(stripUserRequestEnvelope("<USER_REQUEST>\nhello\n</USER_REQUEST>")).toBe("hello");
    expect(await extractLastAssistantMessage(compactPath)).toBe("构建已通过，全部 42 项测试成功，无类型错误。");

    const turns = await extractTurnsFromTranscript(compactPath);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.userText).toBe("帮我检查构建状态");
    expect(turns[0]?.assistantText).toBe("构建已通过，全部 42 项测试成功，无类型错误。");

    const summary = await buildContinuationSummary(compactPath);
    expect(summary).toContain("User: 帮我检查构建状态");
    expect(summary).toContain("Assistant: 构建已通过，全部 42 项测试成功，无类型错误。");
  });
});

describe("hook-event normalization", () => {
  it("maps PreInvocation invocationNum=0 to UserPromptSubmit and skips invocationNum>0", async () => {
    const first = await normalizeAntigravityHookInput({
      conversationId: "conv-1",
      hookEventName: "PreInvocation",
      cwd: "/repo/app",
      modelName: "flash",
      lastUserInput: "Fix lint",
      invocationNum: 0,
      initialNumSteps: 3,
    });
    expect(first.envelope?.event).toBe("UserPromptSubmit");
    expect(first.envelope?.prompt).toBe("Fix lint");
    expect(first.envelope?.turnId).toBe("conv-1:turn-3");

    const followup = await normalizeAntigravityHookInput({
      conversationId: "conv-1",
      hookEventName: "PreInvocation",
      cwd: "/repo/app",
      invocationNum: 2,
      initialNumSteps: 5,
    });
    expect(followup.envelope).toBeNull();
  });

  it("uses monotonic transcript step_index for Stop turnId/hookId even when executionNum resets to 0", async () => {
    const first = await normalizeAntigravityHookInput(
      {
        conversationId: "conv-1",
        hookEventName: "Stop",
        cwd: "/repo/app",
        executionNum: 0,
        transcriptPath: "/tmp/t.jsonl",
      },
      { readLastAssistantMessage: async () => ({ text: "第一轮回复", stepIndex: 12 }) },
    );
    const second = await normalizeAntigravityHookInput(
      {
        conversationId: "conv-1",
        hookEventName: "Stop",
        cwd: "/repo/app",
        executionNum: 0,
        transcriptPath: "/tmp/t.jsonl",
      },
      { readLastAssistantMessage: async () => ({ text: "第二轮回复", stepIndex: 25 }) },
    );
    expect(first.envelope?.turnId).toBe("conv-1:step-12");
    expect(second.envelope?.turnId).toBe("conv-1:step-25");
    expect(first.envelope?.hookId).not.toBe(second.envelope?.hookId);
  });

  it("ignores internal relay conversations and suppresses echoed relayed prompts", async () => {
    const relayPre = await normalizeAntigravityHookInput({
      conversationId: "conv-relay-1",
      hookEventName: "PreInvocation",
      cwd: "/repo/app",
      lastUserInput: "[FEISHU_RELAY_INTERNAL]\n转发消息给原会话",
      invocationNum: 0,
      initialNumSteps: 1,
    });
    const relayStop = await normalizeAntigravityHookInput({
      conversationId: "conv-relay-1",
      hookEventName: "Stop",
      cwd: "/repo/app",
      lastUserInput: "[FEISHU_RELAY_INTERNAL]\n转发消息给原会话",
      executionNum: 0,
    });
    const relayedEcho = await normalizeAntigravityHookInput({
      conversationId: "conv-orig-1",
      hookEventName: "PreInvocation",
      cwd: "/repo/app",
      lastUserInput: "[来自飞书的用户消息] 顺便补一下单元测试",
      invocationNum: 0,
      initialNumSteps: 5,
    });
    expect(relayPre.envelope).toBeNull();
    expect(relayStop.envelope).toBeNull();
    expect(relayedEcho.envelope).toBeNull();
  });

  it("emits non-blocking Feishu notifications for ask_question and RequestFeedback plans on PreToolUse", async () => {
    const ask = await normalizeAntigravityHookInput({
      conversationId: "conv-1",
      hookEventName: "PreToolUse",
      cwd: "/repo/app",
      stepIdx: 9,
      toolCall: {
        id: "call_ask_1",
        name: "ask_question",
        args: {
          questions: [
            {
              question: "选择部署方式",
              options: ["(Recommended) 方案 A", "方案 B"],
            },
          ],
        },
      },
    });
    expect(ask.envelope?.event).toBe("Stop");
    expect(ask.envelope?.turnId).toBe("conv-1:wait-call_ask_1");
    expect(ask.envelope?.lastAssistantMessage).toContain("Antigravity 正在等待你的选择");
    expect(ask.envelope?.lastAssistantMessage).toContain("选择部署方式");
    expect(ask.envelope?.lastAssistantMessage).toContain("(Recommended) 方案 A");
    expect(renderAntigravityHookResponse("PreToolUse", "ignored")).toEqual({ decision: "allow" });

    const plan = await normalizeAntigravityHookInput({
      conversationId: "conv-1",
      hookEventName: "PreToolUse",
      cwd: "/repo/app",
      toolCall: {
        id: "call_plan_1",
        name: "write_file",
        args: {
          Path: "/tmp/implementation_plan.md",
          ArtifactMetadata: { RequestFeedback: true, Summary: "重构认证模块", UserFacing: true },
        },
      },
    });
    expect(plan.envelope?.lastAssistantMessage).toContain("implementation_plan.md");
    expect(plan.envelope?.lastAssistantMessage).toContain("重构认证模块");

    const normalWrite = await normalizeAntigravityHookInput({
      conversationId: "conv-1",
      hookEventName: "PreToolUse",
      cwd: "/repo/app",
      toolCall: {
        id: "call_normal_1",
        name: "write_file",
        args: { Path: "/repo/app/index.ts" },
      },
    });
    expect(normalWrite.envelope).toBeNull();
  });

  it("renders strict protojson responses for Stop vs non-Stop hooks", () => {
    expect(renderAntigravityHookResponse("Stop", "继续执行单测")).toEqual({
      decision: "continue",
      reason: "继续执行单测",
    });
    expect(renderAntigravityHookResponse("Stop", null)).toEqual({});
    expect(renderAntigravityHookResponse("PreInvocation", "ignored")).toEqual({});
    expect(renderAntigravityHookResponse("PostToolUse", "ignored")).toEqual({});
  });
});

describe("ConversationService client & in-place relay wake-up workaround", () => {
  it("wakes an idle conversation in-place via a flash_lite relay and auto-deletes the relay", async () => {
    const dir = await makeTempDir();
    const transcriptPath = path.join(dir, "transcript.jsonl");
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n分析飞书插件\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "已完成架构分析。" }),
      ].join("\n"),
    );

    const calls: Array<{ method: string; body: Record<string, unknown>; csrf: string | undefined }> = [];
    const deletedIds: string[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const method = req.url?.split("/").pop() ?? "";
      calls.push({ method, body, csrf: req.headers["x-antigravity-csrf-token"] as string | undefined });

      res.setHeader("Content-Type", "application/json");
      if (method === "GetConversation") {
        res.end(
          JSON.stringify({
            id: body.conversationId,
            metadata: { projectId: "proj-1" },
            annotations: { title: "飞书插件开发" },
            state: { summary: "飞书插件开发", runState: "RUN_STATE_IDLE" },
          }),
        );
        return;
      }
      if (method === "CreateConversation") {
        res.end(
          JSON.stringify({
            conversation: {
              id: "conv-relay-2",
              metadata: { projectId: "outside-of-project" },
              annotations: { title: body.title },
              state: { runState: "RUN_STATE_RUNNING" },
            },
          }),
        );
        return;
      }
      if (method === "DeleteConversation") {
        deletedIds.push(String(body.conversationId));
        res.end("{}");
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind mock server");

    try {
      const client = new AntigravityConversationClient({
        endpoint: { lsAddress: `127.0.0.1:${address.port}`, csrfToken: "csrf-secret" },
        resolveTranscriptPath: () => transcriptPath,
      });

      const chainedEvents: ConversationChainedEvent[] = [];
      const adapter = new AntigravityInboundAdapter({
        client,
        relayPollIntervalMs: 20,
        relayCleanupTimeoutMs: 500,
        resolveTranscriptPath: () => transcriptPath,
        onConversationChained: (event) => {
          chainedEvents.push(event);
        },
      });

      const read = await adapter.readThread("conv-idle-1");
      expect(read.thread.status.type).toBe("idle");

      const started = await adapter.startTurn({
        threadId: "conv-idle-1",
        clientUserMessageId: "feishu:msg-1",
        input: [{ type: "text", text: "顺便补一下单元测试" }],
        cwd: "/repo/app",
      });

      expect(started.turn.id).toContain("conv-relay-2");
      // Original conversation is woken in-place, so no rebinding/chaining occurs.
      expect(chainedEvents).toEqual([]);

      const createCall = calls.find((c) => c.method === "CreateConversation");
      expect(createCall?.csrf).toBe("csrf-secret");
      expect(createCall?.body.projectId).toBe("proj-1");
      expect(createCall?.body.model).toBe("flash_lite");
      expect(createCall?.body.tags).toEqual(["antigravity-feishu-relay"]);
      const promptItems = createCall?.body.prompt as Array<{ text: string }>;
      expect(promptItems[0]?.text).toContain("[FEISHU_RELAY_INTERNAL]");
      expect(promptItems[0]?.text).toContain("conv-idle-1");
      expect(promptItems[0]?.text).toContain("顺便补一下单元测试");

      // Wait briefly for automatic relay cleanup once relay returns to RUN_STATE_IDLE.
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(deletedIds).toEqual(["conv-relay-2"]);
      adapter.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("delivers directly via sidecar.sock (agentapi send-message) without creating any relay conversation", async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, "sidecar.sock");
    const received: Array<{ type: string; conversationId: string; prompt: string }> = [];

    const sidecarServer = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const idx = buf.indexOf("\n");
        if (idx === -1) return;
        const req = JSON.parse(buf.slice(0, idx)) as { type: string; conversationId: string; prompt: string };
        received.push(req);
        socket.end(`${JSON.stringify({ ok: true, stdout: "sent" })}\n`);
      });
    });
    await new Promise<void>((resolve) => sidecarServer.listen(socketPath, resolve));

    let createCalled = false;
    try {
      const adapter = new AntigravityInboundAdapter({
        client: {
          getConversation: async (id) => ({
            id,
            metadata: { projectId: "proj-1" },
            state: { runState: "RUN_STATE_IDLE" },
          }),
          createConversation: async () => {
            createCalled = true;
            throw new Error("should not create relay when sidecar succeeds");
          },
          updateConversation: async (input) => ({ id: input.conversationId }),
        },
        continueConversation: ({ conversationId, promptText }) =>
          sendMessageViaSidecar({ socketPath, conversationId, promptText }),
      });

      const started = await adapter.startTurn({
        threadId: "conv-orig-1",
        clientUserMessageId: "feishu:msg-sidecar-1",
        input: [{ type: "text", text: "直接通过 sidecar 唤醒" }],
        cwd: "/repo/app",
      });

      expect(started.turn.id).toContain("ag-sidecar-conv-orig-1");
      expect(createCalled).toBe(false);
      expect(received).toEqual([
        {
          type: "send-message",
          conversationId: "conv-orig-1",
          prompt: "直接通过 sidecar 唤醒",
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
    }
  });
});
