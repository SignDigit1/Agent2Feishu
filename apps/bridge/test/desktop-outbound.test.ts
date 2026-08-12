import { basename } from "node:path";

import type { HookEnvelope } from "@codex-feishu/core/contracts";
import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DesktopOutboundOrchestrator,
  type DesktopOutboundSender,
  type DesktopReplyStream,
  type DesktopThreadReader,
} from "../src/orchestrator.js";

const stores: SyncStore[] = [];

function promptHook(sessionId: string, prompt: string, turnId = "turn-1"): HookEnvelope {
  return {
    sessionId,
    turnId,
    event: "UserPromptSubmit",
    cwd: "/Users/example/projects/bluetooth",
    model: "gpt-5",
    prompt,
    lastAssistantMessage: null,
    stopHookActive: false,
  };
}

function stopHook(sessionId: string, reply: string, turnId = "turn-1"): HookEnvelope {
  return {
    ...promptHook(sessionId, "", turnId),
    event: "Stop",
    prompt: null,
    lastAssistantMessage: reply,
  };
}

function toolHook(sessionId: string, toolName: string, output: string): HookEnvelope {
  return {
    ...promptHook(sessionId, output),
    event: "PostToolUse",
    toolName,
  };
}

function threadReader(): DesktopThreadReader {
  const thread = {
    id: "thr-1",
    cwd: "/Users/example/projects/bluetooth",
    name: "Fix Bluetooth",
    preview: "Fix Bluetooth",
    source: "vscode" as const,
  };
  return {
    readThread: vi.fn(async () => thread),
    listThreads: vi.fn(async () => [thread]),
  };
}

class FakeFeishu implements DesktopOutboundSender {
  readonly createChat = vi.fn(async () => ({ chatId: "oc-1" }));
  readonly requests: Array<{ chatId: string; turnId: string; text: string }> = [];
  readonly stages: Array<{ chatId: string; turnId: string; label: string }> = [];
  #replyCount = 0;

  async sendDesktopRequest(input: { chatId: string; turnId: string; text: string }): Promise<{ messageId: string }> {
    this.requests.push(input);
    return { messageId: `om-${this.requests.length}` };
  }

  async createReplyStream(input: { chatId: string; turnId: string; sourceMessageId: string }): Promise<DesktopReplyStream> {
    this.#replyCount += 1;
    return {
      append: vi.fn(async () => undefined),
      finish: vi.fn(async () => undefined),
    };
  }

  async updateStage(input: { chatId: string; turnId: string; label: string }): Promise<void> {
    this.stages.push(input);
  }

  sentKinds(): string[] {
    return [...this.requests.map(() => "desktop-request"), ...Array.from({ length: this.#replyCount }, () => "reply-card")];
  }

  replyCount(): number {
    return this.#replyCount;
  }
}

function openStore(): SyncStore {
  const store = SyncStore.open(":memory:");
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("DesktopOutboundOrchestrator", () => {
  it("defers a desktop request until the first reply creates exactly one group and reply card", async () => {
    const store = openStore();
    const feishu = new FakeFeishu();
    const orchestrator = new DesktopOutboundOrchestrator({
      store,
      threadReader: threadReader(),
      compatibility: { mode: "full" },
      groups: { ensureChatForFirstReply: feishu.createChat, reconcileChatName: vi.fn(async () => "unchanged") },
      sender: feishu,
    });

    await orchestrator.onHook(promptHook("thr-1", "Fix Bluetooth"));
    expect(feishu.createChat).not.toHaveBeenCalled();

    await orchestrator.onHook(stopHook("thr-1", "Fixed and tested"));
    expect(feishu.createChat).toHaveBeenCalledTimes(1);
    expect(feishu.sentKinds()).toEqual(["desktop-request", "reply-card"]);

    await orchestrator.onHook(stopHook("thr-1", "Fixed and tested"));
    expect(feishu.createChat).toHaveBeenCalledTimes(1);
    expect(feishu.replyCount()).toBe(1);
  });

  it("redacts visible text and never forwards PostToolUse output", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "bluetooth" });
    const feishu = new FakeFeishu();
    const orchestrator = new DesktopOutboundOrchestrator({
      store,
      threadReader: threadReader(),
      compatibility: { mode: "full" },
      groups: { ensureChatForFirstReply: feishu.createChat, reconcileChatName: vi.fn(async () => "unchanged") },
      sender: feishu,
    });

    await orchestrator.onHook(promptHook("thr-1", "Read /Users/example/secret.txt token=very-secret"));
    await orchestrator.onHook(toolHook("thr-1", "Read", "tool output /Users/example/private.log token=leak"));

    expect(feishu.requests[0]?.text).toBe("Read secret.txt token=[REDACTED]");
    expect(feishu.stages).toEqual([{ chatId: "oc-1", turnId: "turn-1", label: "正在读取" }]);
    expect(JSON.stringify(feishu.stages)).not.toContain("leak");
  });

  it("does not create a group in outbound-only mode and records an actionable warning", async () => {
    const store = openStore();
    const feishu = new FakeFeishu();
    const warn = vi.fn();
    const orchestrator = new DesktopOutboundOrchestrator({
      store,
      threadReader: null,
      compatibility: { mode: "outbound-only" },
      groups: { ensureChatForFirstReply: feishu.createChat, reconcileChatName: vi.fn(async () => "unchanged") },
      sender: feishu,
      warn,
    });

    await orchestrator.onHook(stopHook("thr-1", "Fixed and tested"));

    expect(feishu.createChat).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("outbound-only"));
  });

  it("keeps full diffs, system prompts, and reasoning out of desktop reply cards", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "bluetooth" });
    const feishu = new FakeFeishu();
    const streams: DesktopReplyStream[] = [];
    vi.spyOn(feishu, "createReplyStream").mockImplementation(async () => {
      const stream: DesktopReplyStream = { append: vi.fn(async () => undefined), finish: vi.fn(async () => undefined) };
      streams.push(stream);
      return stream;
    });
    const orchestrator = new DesktopOutboundOrchestrator({
      store,
      threadReader: threadReader(),
      compatibility: { mode: "full" },
      groups: { ensureChatForFirstReply: feishu.createChat, reconcileChatName: vi.fn(async () => "unchanged") },
      sender: feishu,
    });

    await orchestrator.onHook(promptHook("thr-1", "Fix Bluetooth"));
    await orchestrator.onHook(stopHook("thr-1", "diff --git a/secret.ts b/secret.ts\n@@ -1 +1 @@\n-token=leak\n+token=leak"));

    expect(vi.mocked(streams[0]?.append)).toHaveBeenCalledWith("详细内容仅保留在本机 Codex 任务中。");
  });

  it("reconciles active and archived mapped desktop thread names without sending messages", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: basename("/Users/example/projects/bluetooth") });
    const feishu = new FakeFeishu();
    const reader = threadReader();
    const reconcileChatName = vi.fn(async () => "unchanged" as const);
    const orchestrator = new DesktopOutboundOrchestrator({
      store,
      threadReader: reader,
      compatibility: { mode: "full" },
      groups: { ensureChatForFirstReply: feishu.createChat, reconcileChatName },
      sender: feishu,
    });

    await orchestrator.reconcileMappedThreads();

    expect(reader.listThreads).toHaveBeenCalledWith({ archived: false });
    expect(reader.listThreads).toHaveBeenCalledWith({ archived: true });
    expect(reconcileChatName).toHaveBeenCalledWith(expect.objectContaining({ archived: false }));
    expect(feishu.requests).toEqual([]);
  });
});
