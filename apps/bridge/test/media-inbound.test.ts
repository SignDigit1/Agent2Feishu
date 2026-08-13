import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import { SyncStore } from "@codex-feishu/core/store";
import type { LocalAttachment } from "@codex-feishu/feishu/media";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InboundRunner, type InboundCodexFacade } from "../src/inbound-runner.js";

const stores: SyncStore[] = [];

function openStore(): SyncStore {
  const store = SyncStore.open(":memory:");
  stores.push(store);
  store.bindThreadChat({ threadId: "thr-media", chatId: "oc-media", projectKey: "project-media", cwd: "/repo/media" });
  store.saveProjectPolicy({ projectKey: "project-media", accessMode: "workspace-write" });
  return store;
}

function message(): InboundFeishuMessage {
  return {
    eventId: "evt-media", messageId: "om-media", chatId: "oc-media", senderOpenId: "ou-owner",
    text: "inspect these", mentionedBot: true, createdAt: 1,
    attachments: [
      { fileKey: "img", name: "private.png", mimeType: "image/png", sizeBytes: 4 },
      { fileKey: "file", name: "private.txt", mimeType: "text/plain", sizeBytes: 4 },
    ],
  };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe("inbound attachment lifecycle", () => {
  it("preflights before resume, maps downloaded inputs, and cleans them after terminal status", async () => {
    // Break caught: starting Codex before limits, sending remote descriptors instead of local inputs, or leaking terminal files.
    const calls: string[] = [];
    const startTurn = vi.fn(async () => ({ turn: { id: "turn-media" } }));
    const codex: InboundCodexFacade = {
      readThread: async (threadId) => ({ thread: { id: threadId, cwd: "/repo/media", status: { type: "idle" } } }),
      resumeThread: async ({ threadId }) => { calls.push("resume"); return { thread: { id: threadId, cwd: "/repo/media", status: { type: "idle" } } }; },
      startTurn,
      interruptTurn: async () => ({}),
    };
    const local: LocalAttachment[] = [
      { kind: "image", path: "/private/media/random.png", sizeBytes: 4 },
      { kind: "file", path: "/private/media/random.txt", sizeBytes: 4 },
    ];
    const media = {
      preflightAttachments: vi.fn(() => calls.push("preflight")),
      downloadAttachments: vi.fn(async () => { calls.push("download"); return local; }),
      cleanupAttachments: vi.fn(async () => { calls.push("cleanup"); }),
    };
    const runner = new InboundRunner({
      store: openStore(), codex, compatibility: { mode: "full" }, media,
      sender: { createReplyStream: vi.fn(async () => ({ append: async () => undefined, finish: async () => undefined })) },
    });

    await runner.onMessage(message());

    expect(calls.slice(0, 3)).toEqual(["preflight", "resume", "download"]);
    expect(startTurn).toHaveBeenCalledWith(expect.objectContaining({ input: [
      expect.objectContaining({ type: "text", text: "inspect these" }),
      { type: "localImage", path: "/private/media/random.png" },
      expect.objectContaining({ type: "text", text: expect.stringContaining("/private/media/random.txt") }),
    ] }));
    expect(JSON.stringify(startTurn.mock.calls[0]?.[0]?.input)).not.toContain("private.png");

    await runner.onNotification({ method: "turn/completed", params: { threadId: "thr-media", turn: { id: "turn-media" } } });
    expect(media.cleanupAttachments).toHaveBeenCalledWith("feishu:om-media");
  });

  it("rejects a declared limit violation before thread/resume or turn/start", async () => {
    // Break caught: an invalid attachment request reaching the App Server before media admission.
    const rejection = Object.assign(new Error("too many"), { code: "too_many_attachments" });
    const codex: InboundCodexFacade = {
      readThread: vi.fn(), resumeThread: vi.fn(), startTurn: vi.fn(), interruptTurn: vi.fn(),
    };
    const media = {
      preflightAttachments: vi.fn(() => { throw rejection; }),
      downloadAttachments: vi.fn(), cleanupAttachments: vi.fn(),
    };
    const runner = new InboundRunner({
      store: openStore(), codex, compatibility: { mode: "full" }, media,
      sender: { createReplyStream: vi.fn() },
    });

    await expect(runner.onMessage(message())).rejects.toMatchObject({ code: "too_many_attachments" });
    expect(codex.readThread).not.toHaveBeenCalled();
    expect(codex.resumeThread).not.toHaveBeenCalled();
    expect(codex.startTurn).not.toHaveBeenCalled();
  });

  it("cleans a downloaded turn exactly once after a definite start rejection", async () => {
    // Break caught: nested and outer failure handlers both deleting the same turn, or retaining a definite pre-start failure.
    const invalid = Object.assign(new Error("invalid params"), { code: -32602 });
    const codex: InboundCodexFacade = {
      readThread: async (threadId) => ({ thread: { id: threadId, cwd: "/repo/media", status: { type: "idle" } } }),
      resumeThread: async ({ threadId }) => ({ thread: { id: threadId, cwd: "/repo/media", status: { type: "idle" } } }),
      startTurn: vi.fn(async () => { throw invalid; }), interruptTurn: vi.fn(),
    };
    const media = {
      preflightAttachments: vi.fn(),
      downloadAttachments: vi.fn(async () => [{ kind: "file" as const, path: "/private/media/random.txt", sizeBytes: 4 }]),
      cleanupAttachments: vi.fn(async () => undefined),
    };
    const runner = new InboundRunner({
      store: openStore(), codex, compatibility: { mode: "full" }, media,
      sender: { createReplyStream: vi.fn(async () => ({ append: async () => undefined, finish: async () => undefined })) },
    });

    await expect(runner.onMessage(message())).rejects.toThrow("invalid params");
    expect(media.cleanupAttachments).toHaveBeenCalledOnce();
    expect(media.cleanupAttachments).toHaveBeenCalledWith("feishu:om-media");
  });
});
