import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InboundRunner, type InboundCodexFacade } from "../src/inbound-runner.js";
import { DesktopOutboundOrchestrator } from "../src/orchestrator.js";

const stores: SyncStore[] = [];

function message(messageId: string, text: string): InboundFeishuMessage {
  return {
    eventId: `evt-${messageId}`,
    messageId,
    chatId: "oc-1",
    senderOpenId: "ou-owner",
    text,
    mentionedBot: true,
    createdAt: 100,
    attachments: [{ fileKey: "file-1", name: "report.md", mimeType: "text/markdown", sizeBytes: 42 }],
  };
}

class FakeCodex implements InboundCodexFacade {
  readonly calls: string[] = [];
  #status: "idle" | "active" = "idle";

  setThreadStatus(status: "idle" | "active"): void {
    this.#status = status;
  }

  async readThread(threadId: string) {
    return {
      thread: {
        id: threadId,
        cwd: "/repo/project",
        status: this.#status === "active" ? { type: "active", activeFlags: [] } : { type: "idle" },
      },
    };
  }

  async resumeThread(input: { threadId: string }) {
    this.calls.push("thread/resume");
    return {
      thread: {
        id: input.threadId,
        cwd: "/repo/project",
        status: this.#status === "active" ? { type: "active", activeFlags: [] } : { type: "idle" },
      },
    };
  }

  readonly startTurn = vi.fn(async (input: Parameters<InboundCodexFacade["startTurn"]>[0]) => {
    this.calls.push("turn/start");
    return { turn: { id: "turn-feishu-1", status: "inProgress" }, input };
  });

  async interruptTurn(_threadId: string, _turnId: string) {
    this.calls.push("turn/interrupt");
    return {};
  }
}

function openStore(): SyncStore {
  const store = SyncStore.open(":memory:");
  stores.push(store);
  store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
  store.saveProjectPolicy({ projectKey: "project-1", accessMode: "workspace-write" });
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("InboundRunner", () => {
  it("resumes the exact mapped idle thread, starts one Feishu-origin turn, and opens its reply stream", async () => {
    // Break caught: routing an admitted request to a new/wrong thread, losing its source anchor, or using desktop policy.
    const store = openStore();
    const codex = new FakeCodex();
    const createReplyStream = vi.fn(async () => ({ append: vi.fn(async () => undefined), finish: vi.fn(async () => undefined) }));
    const runner = new InboundRunner({
      store,
      codex,
      compatibility: { mode: "full" },
      sender: { createReplyStream },
    });

    await runner.onMessage(message("om-1", "run tests"));

    expect(codex.calls).toEqual(["thread/resume", "turn/start"]);
    expect(createReplyStream).toHaveBeenCalledWith(expect.objectContaining({
      chatId: "oc-1",
      sourceMessageId: "om-1",
      turnId: "feishu:om-1",
    }));
    expect(codex.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thr-1",
      clientUserMessageId: "feishu:om-1",
      cwd: "/repo/project",
      sandboxPolicy: expect.objectContaining({ type: "workspaceWrite", writableRoots: ["/repo/project"] }),
      input: [
        expect.objectContaining({ type: "text", text: expect.stringContaining("run tests") }),
        expect.objectContaining({ type: "text", text: expect.stringContaining("report.md") }),
      ],
    }));
    expect(store.findOutboundIntent("feishu-turn:om-1")).toMatchObject({
      state: "pending",
      payload: expect.objectContaining({ phase: "running", turnId: "turn-feishu-1" }),
    });
    expect(store.findOutboundIntent("feishu-origin:turn-feishu-1")).toMatchObject({ state: "completed" });
  });

  it("queues active desktop and bridge turns in FIFO order and interrupts only after an explicit stop", async () => {
    // Break caught: steering an active desktop turn or interrupting it merely because another Feishu request arrives.
    const store = openStore();
    const codex = new FakeCodex();
    const runner = new InboundRunner({
      store,
      codex,
      compatibility: { mode: "full" },
      sender: { createReplyStream: vi.fn(async () => ({ append: async () => undefined, finish: async () => undefined })) },
    });
    codex.setThreadStatus("active");

    await runner.onMessage(message("om-2", "also lint"));
    await runner.onMessage({ ...message("om-3", "then typecheck"), createdAt: 101 });

    expect(store.claimNextInput("thr-1")?.messageId).toBe("om-2");
    expect(store.claimNextInput("thr-1")?.messageId).toBe("om-3");
    expect(codex.calls).toEqual([]);
    await expect(runner.stop("thr-1")).resolves.toEqual({ interrupted: false, reason: "not_bridge_owned" });

    codex.setThreadStatus("idle");
    await runner.onMessage(message("om-4", "start bridge turn"));
    await expect(runner.stop("thr-1")).resolves.toEqual({ interrupted: true, turnId: "turn-feishu-1" });
    expect(codex.calls.at(-1)).toBe("turn/interrupt");
  });

  it("does not start an inbound turn when App Server compatibility is outbound-only", async () => {
    // Break caught: silently treating the outbound-only compatibility fallback as a writable Codex control plane.
    const store = openStore();
    const codex = new FakeCodex();
    const notice = vi.fn();
    const runner = new InboundRunner({
      store,
      codex,
      compatibility: { mode: "outbound-only" },
      sender: { createReplyStream: vi.fn() },
      notice,
    });

    await expect(runner.onMessage(message("om-outbound", "do not run"))).resolves.toEqual({ accepted: false, reason: "outbound_only" });
    expect(codex.calls).toEqual([]);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ kind: "inbound_rejected", reason: "outbound_only" }));
  });

  it("does not mirror a registered Feishu-origin turn back into the same chat through Hooks", async () => {
    // Break caught: a Feishu-started turn creating a second desktop-request/reply pair when its Hooks arrive.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "feishu-origin:turn-feishu-1",
      kind: "feishu-origin",
      payload: { intentKey: "feishu-turn:om-1", threadId: "thr-1", messageId: "om-1" },
    });
    store.completeOutboundIntent("feishu-origin:turn-feishu-1");
    const sender = {
      sendDesktopRequest: vi.fn(async () => ({ messageId: "om-duplicate" })),
      createReplyStream: vi.fn(async () => ({ append: async () => undefined, finish: async () => undefined })),
    };
    const orchestrator = new DesktopOutboundOrchestrator({
      store,
      threadReader: null,
      compatibility: { mode: "full" },
      groups: { ensureChatForFirstReply: vi.fn(), reconcileChatName: vi.fn() },
      sender,
    });

    await orchestrator.onHook({
      sessionId: "thr-1",
      turnId: "turn-feishu-1",
      event: "UserPromptSubmit",
      cwd: "/repo/project",
      model: null,
      prompt: "run tests",
      lastAssistantMessage: null,
      stopHookActive: false,
    });

    expect(sender.sendDesktopRequest).not.toHaveBeenCalled();
  });
});
