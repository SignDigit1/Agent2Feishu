import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InboundRunner } from "../src/inbound-runner.js";

const stores: SyncStore[] = [];

function message(): InboundFeishuMessage {
  return {
    eventId: "evt-1",
    messageId: "om-1",
    chatId: "oc-1",
    senderOpenId: "ou-owner",
    text: "resume after crash",
    mentionedBot: true,
    createdAt: 100,
    attachments: [],
  };
}

function openStore(): SyncStore {
  const store = SyncStore.open(":memory:");
  stores.push(store);
  store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: "/repo" });
  store.saveProjectPolicy({ projectKey: "project-1", accessMode: "workspace-write" });
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("InboundRunner recovery", () => {
  it("heartbeats a live starting reservation so a second runner cannot recover it after the original lease window", async () => {
    vi.useFakeTimers();
    try {
      const store = openStore();
      let now = 0;
      let releaseResume!: () => void;
      const blockedResume = new Promise<void>((resolve) => { releaseResume = resolve; });
      const codex = {
        readThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
        resumeThread: vi.fn(async () => { await blockedResume; return { thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } }; }),
        startTurn: vi.fn(async () => ({ turn: { id: "turn-live" } })),
        interruptTurn: vi.fn(async () => ({})),
      };
      const first = new InboundRunner({ store, codex, compatibility: { mode: "full" }, sender: { createReplyStream: vi.fn(async () => ({ append: async () => undefined, finish: async () => undefined })) }, now: () => now, leaseMs: 100, heartbeatMs: 10 });
      const starting = first.onMessage(message());
      await vi.waitFor(() => expect(codex.resumeThread).toHaveBeenCalledOnce());
      now = 150;
      await vi.advanceTimersByTimeAsync(10);
      const second = new InboundRunner({ store, codex, compatibility: { mode: "full" }, sender: { createReplyStream: vi.fn() }, now: () => now, leaseMs: 100, heartbeatMs: 10 });
      expect(store.findOutboundIntent("feishu-turn:om-1")?.state).toBe("pending");
      expect(second.recover()).toEqual({ needsConfirmation: 0 });
      releaseResume();
      await starting;
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not recover a starting intent still leased by another live runner", () => {
    // Break caught: constructing a second runner mutates a live owner's
    // request to needs_confirmation without first winning its expired lease.
    const store = openStore();
    store.claimOutboundIntentAttempt({
      intent: { idempotencyKey: "feishu-turn:live", kind: "feishu-turn", payload: { phase: "starting", messageId: "live", threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", text: "x", attachments: [], continuation: "x", clientUserMessageId: "feishu:live" } },
      ownerToken: "live-runner",
      now: 100,
      leaseExpiresAt: 10_000,
    });
    const runner = new InboundRunner({
      store,
      codex: { readThread: vi.fn(), resumeThread: vi.fn(), startTurn: vi.fn(), interruptTurn: vi.fn() },
      compatibility: { mode: "full" },
      sender: { createReplyStream: vi.fn() },
      now: () => 100,
    });

    expect(store.findOutboundIntent("feishu-turn:live")?.state).toBe("pending");
    expect(runner.recover()).toEqual({ needsConfirmation: 0 });
  });

  it("immediately takes over an unexpired crashed lease only with explicit production recovery authority", () => {
    const store = openStore();
    store.claimOutboundIntentAttempt({
      intent: { idempotencyKey: "feishu-turn:restart", kind: "feishu-turn", payload: { phase: "starting", messageId: "restart", threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", text: "x", attachments: [], continuation: "x", clientUserMessageId: "feishu:restart" } },
      ownerToken: "dead-production", now: 1, leaseExpiresAt: 99_999,
    });
    const runner = new InboundRunner({
      store, codex: { readThread: vi.fn(), resumeThread: vi.fn(), startTurn: vi.fn(), interruptTurn: vi.fn() },
      compatibility: { mode: "full" }, sender: { createReplyStream: vi.fn() }, now: () => 2, recoveryAuthority: true,
    });

    expect(store.findOutboundIntent("feishu-turn:restart")?.state).toBe("needs_confirmation");
    expect(runner.recover()).toEqual({ needsConfirmation: 0 });
  });

  it("recovers an expired running lease to needs_confirmation without replaying turn/start", () => {
    const store = openStore();
    store.claimOutboundIntentAttempt({
      intent: { idempotencyKey: "feishu-turn:expired", kind: "feishu-turn", payload: { phase: "running", messageId: "expired", threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", text: "x", attachments: [], continuation: "x", clientUserMessageId: "feishu:expired", turnId: "turn-expired" } },
      ownerToken: "crashed-runner",
      now: 1,
      leaseExpiresAt: 2,
    });
    const runner = new InboundRunner({
      store,
      codex: { readThread: vi.fn(), resumeThread: vi.fn(), startTurn: vi.fn(), interruptTurn: vi.fn() },
      compatibility: { mode: "full" },
      sender: { createReplyStream: vi.fn() },
      now: () => 3,
    });

    expect(store.findOutboundIntent("feishu-turn:expired")?.state).toBe("needs_confirmation");
    expect(runner.recover()).toEqual({ needsConfirmation: 0 });
  });

  it("marks a starting/running Feishu turn as needs_confirmation on restart and never calls turn/start again", async () => {
    // Break caught: replaying a possibly accepted App Server start after process restart.
    const store = openStore();
    store.recordOutboundIntent({
      idempotencyKey: "feishu-turn:om-1",
      kind: "feishu-turn",
      payload: { phase: "running", messageId: "om-1", threadId: "thr-1", turnId: "turn-1" },
    });
    const codex = {
      readThread: vi.fn(),
      resumeThread: vi.fn(),
      startTurn: vi.fn(),
      interruptTurn: vi.fn(),
    };
    const runner = new InboundRunner({
      store,
      codex,
      compatibility: { mode: "full" },
      sender: { createReplyStream: vi.fn() },
    });

    expect(store.findOutboundIntent("feishu-turn:om-1")?.state).toBe("needs_confirmation");
    expect(runner.recover()).toEqual({ needsConfirmation: 0 });
    await expect(runner.onMessage(message())).resolves.toEqual({ accepted: false, reason: "needs_confirmation" });
    expect(codex.startTurn).not.toHaveBeenCalled();
  });

  it("finishes the bridge-owned reply stream and terminal intent from the App Server completion notification", async () => {
    // Break caught: leaving the card in streaming mode or treating a completed Feishu turn as restart-ambiguous.
    const store = openStore();
    const stream = { append: vi.fn(async () => undefined), finish: vi.fn(async () => undefined) };
    const codex = {
      readThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      resumeThread: vi.fn(async () => ({ thread: { id: "thr-1", cwd: "/repo", status: { type: "idle" } } })),
      startTurn: vi.fn(async () => ({ turn: { id: "turn-1", status: "inProgress" } })),
      interruptTurn: vi.fn(async () => ({})),
    };
    const runner = new InboundRunner({
      store,
      codex,
      compatibility: { mode: "full" },
      sender: { createReplyStream: vi.fn(async () => stream) },
    });

    await runner.onMessage(message());
    await runner.onNotification({ method: "item/agentMessage/delta", params: { threadId: "thr-1", turnId: "turn-1", delta: "done" } });
    await runner.onNotification({ method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-1" } } });

    expect(stream.append).toHaveBeenCalledWith("done");
    expect(stream.finish).toHaveBeenCalledOnce();
    expect(store.findOutboundIntent("feishu-turn:om-1")?.state).toBe("completed");
    expect(runner.recover()).toEqual({ needsConfirmation: 0 });
  });
});
