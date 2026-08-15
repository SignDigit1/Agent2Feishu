import { describe, expect, it, vi } from "vitest";

import { CodexDesktopIpcDelivery } from "../src/codex-desktop-ipc.js";

describe("CodexDesktopIpcDelivery", () => {
  it("steers the desktop-owned active turn through the private IPC protocol", async () => {
    const request = vi.fn(async () => ({ resultType: "success" as const, result: { turnId: "turn-active" } }));
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "来自飞书",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-1",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    })).resolves.toEqual({ status: "sent", turnId: "turn-active" });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("thread-follower-steer-turn", {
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
    });
  });

  it("accepts a handled active-turn steer while waiting for the real turn notification", async () => {
    const request = vi.fn(async () => ({ resultType: "success" as const, result: { handled: true } }));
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

  it("starts a desktop-owned idle thread when steering is definitely rejected", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ resultType: "error", error: "Conversation thr-1 does not have an active turn." })
      .mockResolvedValueOnce({ resultType: "success", result: { result: { turn: { id: "turn-new" } } } });
    const delivery = new CodexDesktopIpcDelivery({ request });

    await expect(delivery.send({
      threadId: "thr-1",
      text: "继续",
      cwd: "/repo",
      clientUserMessageId: "feishu:om-2",
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    })).resolves.toEqual({ status: "sent", turnId: "turn-new" });

    expect(request).toHaveBeenNthCalledWith(2, "thread-follower-start-turn", {
      conversationId: "thr-1",
      turnStartParams: {
        input: [{ type: "text", text: "继续", text_elements: [] }],
        clientUserMessageId: "feishu:om-2",
        cwd: "/repo",
        approvalPolicy: "untrusted",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      },
      mcpAppModelContextAttachments: [],
    });
  });

  it("does not retry an issued request whose outcome is unknown", async () => {
    const request = vi.fn(async () => { throw Object.assign(new Error("request timeout"), { issued: true }); });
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
