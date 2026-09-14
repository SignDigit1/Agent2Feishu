import { describe, expect, it, vi } from "vitest";

import { CodexDesktopIpcDelivery } from "../src/codex-desktop-ipc.js";

describe("CodexDesktopIpcDelivery", () => {
  it("interrupts the exact desktop-owned turn through the owner client", async () => {
    // Break caught: desktop-origin cards can render a stop button but the
    // bridge has no exact, owner-routed interrupt path for the active turn.
    const request = vi.fn()
      .mockResolvedValueOnce({ resultType: "success" as const, result: {}, handledByClientId: "owner-1" })
      .mockResolvedValueOnce({ resultType: "success" as const, result: { interruptedTurnId: "turn-pc", ok: true } });
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.interrupt("thr-1", "turn-pc")).resolves.toEqual({ status: "interrupted", turnId: "turn-pc" });

    expect(request).toHaveBeenNthCalledWith(1, "thread-owner-discovery", {
      hostId: "local",
      conversationId: "thr-1",
    });
    expect(request).toHaveBeenNthCalledWith(2, "thread-follower-interrupt-turn", {
      conversationId: "thr-1",
      mode: "user-stop",
      expectedTurnId: "turn-pc",
    }, { targetClientId: "owner-1", version: 4 });
  });

  it("steers the desktop-owned active turn through the private IPC protocol", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ resultType: "success" as const, result: {}, handledByClientId: "owner-1" })
      .mockResolvedValueOnce({ resultType: "success" as const, result: { turnId: "turn-active" } });
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "来自飞书",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-1",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    })).resolves.toEqual({ status: "sent", turnId: "turn-active" });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(1, "thread-owner-discovery", {
      hostId: "local",
      conversationId: "thr-1",
    });
    expect(request).toHaveBeenNthCalledWith(2, "thread-follower-steer-turn", {
      conversationId: "thr-1",
      input: [{ type: "text", text: "来自飞书", text_elements: [] }],
      restoreMessage: {
        id: "feishu:om-1",
        text: "来自飞书",
        cwd: "/repo",
        createdAt: expect.any(Number),
        context: {
          prompt: "来自飞书",
          workspaceRoots: ["/repo"],
          collaborationMode: null,
          commentAttachments: [],
        },
      },
      attachments: [],
      clientUserMessageId: "feishu:om-1",
    }, { targetClientId: "owner-1" });
  });

  it("accepts a successful active-turn steer while waiting for the real turn notification", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ resultType: "success" as const, result: {}, handledByClientId: "owner-1" })
      .mockResolvedValueOnce({ resultType: "success" as const, result: {} });
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "来自飞书",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-handled",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    })).resolves.toEqual({ status: "accepted" });
  });

  it("starts a desktop-owned idle thread through the current version-two protocol", async () => {
    // Break caught: Codex 26.818 rejects the former version-one
    // turnStartParams request and rejects a version-two request without its
    // matching threadId before issuing turn/start.
    const request = vi.fn()
      .mockResolvedValueOnce({ resultType: "success", result: {}, handledByClientId: "owner-1" })
      .mockResolvedValueOnce({ resultType: "error", error: "Conversation thr-1 is not being streamed." })
      .mockResolvedValueOnce({ resultType: "success", result: { result: { turn: { id: "turn-new" } } } });
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "继续",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-2",
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
      model: "gpt-fast",
      effort: "high",
      serviceTier: "fast",
    })).resolves.toEqual({ status: "sent", turnId: "turn-new" });

    expect(request).toHaveBeenNthCalledWith(3, "thread-follower-start-turn", {
      conversationId: "thr-1",
      turnStart: {
        request: {
          threadId: "thr-1",
          input: [{ type: "text", text: "继续", text_elements: [] }],
          clientUserMessageId: "feishu:om-2",
          cwd: "/repo",
          approvalPolicy: "untrusted",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          model: "gpt-fast",
          effort: "high",
          serviceTier: "fast",
        },
        context: {
          attachments: [],
          commentAttachments: [],
          mcpAppModelContextAttachments: [],
        },
      },
    }, { targetClientId: "owner-1", version: 2 });
  });

  it("falls back to the former idle-thread protocol when version two is unavailable", async () => {
    // Break caught: supporting the current Codex app must not strand users who
    // still run a desktop build that only registered start-turn version one.
    const request = vi.fn()
      .mockResolvedValueOnce({ resultType: "success", result: {}, handledByClientId: "owner-1" })
      .mockResolvedValueOnce({ resultType: "error", error: "Conversation thr-1 is not being streamed." })
      .mockResolvedValueOnce({ resultType: "error", error: "no-client-found" })
      .mockResolvedValueOnce({ resultType: "success", result: { result: { turn: { id: "turn-legacy" } } } });
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "继续",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-legacy",
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    })).resolves.toEqual({ status: "sent", turnId: "turn-legacy" });

    expect(request).toHaveBeenNthCalledWith(4, "thread-follower-start-turn", {
      conversationId: "thr-1",
      turnStartParams: {
        input: [{ type: "text", text: "继续", text_elements: [] }],
        clientUserMessageId: "feishu:om-legacy",
        cwd: "/repo",
        approvalPolicy: "untrusted",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      },
      mcpAppModelContextAttachments: [],
    }, { targetClientId: "owner-1", version: 1 });
  });

  it("does not retry an issued request whose outcome is unknown", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ resultType: "success" as const, result: {}, handledByClientId: "owner-1" })
      .mockRejectedValueOnce(Object.assign(new Error("request timeout"), { issued: true }));
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "x",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-3",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "dangerFullAccess" },
    })).resolves.toEqual({ status: "ambiguous" });
  });

  it("retries when the desktop router cannot be reached before issuing", async () => {
    const request = vi.fn(async () => { throw Object.assign(new Error("ENOENT"), { issued: false }); });
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "x",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-4",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "dangerFullAccess" },
    })).resolves.toEqual({ status: "retryable" });
  });
});
