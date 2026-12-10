import { chmod, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  APPROVAL_FOLLOW_SETTLE_MS,
  APPROVAL_SNAPSHOT_TIMEOUT_MS,
  APPROVAL_DISCOVERY_BATCH_SIZE,
  APPROVAL_SNAPSHOT_RECOVERY_LIMIT,
  CodexDesktopApprovalIpc,
  CodexDesktopApprovalResponder,
  CodexDesktopApprovalWatcher,
  buildDesktopApprovalSnapshotMessages,
  MAX_SNAPSHOT_FRAME_BYTES,
  type DesktopApprovalIpc,
} from "../src/codex-desktop-approvals.js";
import { DesktopIpcFrameDecoder } from "../src/codex-desktop-ipc-framing.js";

function desktopFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

describe("Codex desktop approval IPC", () => {
  it("delivers a later approval from the desktop patch stream without polling history", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-approval-stream-"));
    await chmod(directory, 0o700);
    const socketPath = path.join(directory, "router.sock");
    const approval = {
      id: 29,
      method: "item/commandExecution/requestApproval" as const,
      params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-2", startedAtMs: 2, command: "pnpm test" },
    };
    let historyLoads = 0;
    let resolveApproval: ((value: { ownerClientId: string; request: typeof approval }) => void) | undefined;
    const receivedApproval = new Promise<{ ownerClientId: string; request: typeof approval }>((resolve) => { resolveApproval = resolve; });
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let sentStream = false;
      const decoder = new DesktopIpcFrameDecoder(1_048_576, (rawMessage) => {
        if (typeof rawMessage !== "object" || rawMessage === null || Array.isArray(rawMessage)) return;
        const message = rawMessage as Record<string, unknown>;
        if (message.type === "request" && message.method === "initialize") {
          socket.write(desktopFrame({
            type: "response",
            requestId: message.requestId,
            resultType: "success",
            result: { clientId: "approval-follower" },
          }));
          return;
        }
        if (message.type === "request" && message.method === "thread-owner-discovery") {
          socket.write(desktopFrame({
            type: "response",
            requestId: message.requestId,
            resultType: "success",
            handledByClientId: "desktop-owner",
            result: {},
          }));
          return;
        }
        if (message.type === "request" && message.method === "thread-follower-load-complete-history") {
          historyLoads += 1;
          return;
        }
        if (message.type !== "broadcast" || message.method !== "thread-stream-following-changed" || sentStream) return;
        sentStream = true;
        socket.write(desktopFrame({
          type: "broadcast",
          method: "thread-stream-state-changed",
          sourceClientId: "desktop-owner",
          version: 1,
          params: {
            conversationId: "thr-1",
            hostId: "local",
            change: { type: "snapshot", revision: 7, conversationState: { id: "thr-1", requests: [] } },
          },
        }));
        socket.write(desktopFrame({
          type: "broadcast",
          method: "thread-stream-state-changed",
          sourceClientId: "desktop-owner",
          version: 1,
          params: {
            conversationId: "thr-1",
            hostId: "local",
            change: {
              type: "patches",
              baseRevision: 7,
              revision: 8,
              patches: [{ op: "add", path: ["requests", 0], value: approval }],
              acceptedTextChanges: [],
            },
          },
        }));
      });
      socket.on("data", (chunk) => decoder.push(Buffer.from(chunk)));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const ipc = new CodexDesktopApprovalIpc({ socketPath });
    const watcher = new CodexDesktopApprovalWatcher({
      listMappings: () => [{ threadId: "thr-1" }],
      ipc,
      intervalMs: 60_000,
      onRequest: async (ownerClientId, request) => {
        resolveApproval?.({ ownerClientId, request: request as typeof approval });
      },
      onResolved: async () => undefined,
    });
    try {
      await watcher.start();
      const captured = await Promise.race([
        receivedApproval,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("approval patch timed out")), 4_000)),
      ]);
      expect(captured).toEqual({ ownerClientId: "desktop-owner", request: approval });
      expect(historyLoads).toBe(0);
    } finally {
      await watcher.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requests complete history after following a desktop task", () => {
    const messages = buildDesktopApprovalSnapshotMessages("follower-client", "local", ["thr-1"]);

    expect(APPROVAL_FOLLOW_SETTLE_MS).toBeGreaterThanOrEqual(250);
    expect(APPROVAL_SNAPSHOT_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(messages.follow).toEqual([{
      type: "broadcast",
      method: "thread-stream-following-changed",
      sourceClientId: "follower-client",
      version: 1,
      params: { conversationId: "thr-1", hostId: "local", following: true },
    }]);
    expect(messages.load).toEqual([expect.objectContaining({
      type: "request",
      method: "thread-follower-load-complete-history",
      sourceClientId: "follower-client",
      version: 1,
      params: { conversationId: "thr-1" },
    })]);
    expect(messages.load[0]).not.toHaveProperty("targetClientId");
  });

  it("accepts long desktop histories while retaining a private-socket safety bound", () => {
    // Regression: a real pending approval was hidden behind a 69,725,943-byte
    // desktop snapshot and the old 64 MiB limit rejected it before parsing.
    expect(MAX_SNAPSHOT_FRAME_BYTES).toBeGreaterThan(69_725_943);
    expect(MAX_SNAPSHOT_FRAME_BYTES).toBe(256 * 1_048_576);
    expect(APPROVAL_SNAPSHOT_RECOVERY_LIMIT).toBeGreaterThanOrEqual(10);
    expect(APPROVAL_SNAPSHOT_RECOVERY_LIMIT).toBeLessThan(APPROVAL_DISCOVERY_BATCH_SIZE);
  });

  it("uses the snapshot source as the authoritative desktop owner", async () => {
    // A stale desktop client can still answer owner discovery while being
    // unable to serve the task snapshot. The client that actually emits the
    // snapshot is the only safe destination for the approval response.
    const followSnapshots = vi.fn(async () => new Map([
      ["thr-1", { ownerClientId: "actual-owner", requests: [{
          id: 17,
          method: "item/commandExecution/requestApproval" as const,
          params: { threadId: "thr-1", turnId: "turn-1" },
        }] }],
      ["thr-2", { ownerClientId: "actual-owner", requests: [] }],
    ]));
    const discoverOwners = vi.fn(async () => new Map([
      ["thr-1", "stale-owner"],
      ["thr-2", "stale-owner"],
    ]));
    const ipc = new CodexDesktopApprovalIpc({ discoverOwners, followSnapshots });

    await expect(ipc.snapshotMany(["thr-1", "thr-2"])).resolves.toEqual(new Map([
      ["thr-1", { ownerClientId: "actual-owner", requests: [{
        id: 17,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr-1", turnId: "turn-1" },
      }] }],
      ["thr-2", { ownerClientId: "actual-owner", requests: [] }],
    ]));
    expect(discoverOwners).toHaveBeenCalledWith(expect.any(String), "local", ["thr-1", "thr-2"]);
    expect(followSnapshots).toHaveBeenCalledWith(expect.any(String), "local", ["thr-1", "thr-2"]);
  });

  it("discovers large mapped-task sets in bounded batches", async () => {
    const threadIds = Array.from({ length: APPROVAL_DISCOVERY_BATCH_SIZE * 2 + 1 }, (_, index) => `thr-${index}`);
    const discoverOwners = vi.fn(async (_socket: string, _host: string, batch: string[]) => new Map(batch.map((threadId) => [threadId, `owner-${threadId}`])));
    const followSnapshots = vi.fn(async (_socket: string, _host: string, batch: string[]) => new Map(batch.map((threadId) => [threadId, { ownerClientId: `owner-${threadId}`, requests: [] }])));
    const ipc = new CodexDesktopApprovalIpc({ discoverOwners, followSnapshots });

    await expect(ipc.snapshotMany(threadIds)).resolves.toHaveProperty("size", threadIds.length);
    expect(discoverOwners.mock.calls.map((call) => call[2].length)).toEqual([
      APPROVAL_DISCOVERY_BATCH_SIZE,
      APPROVAL_DISCOVERY_BATCH_SIZE,
      1,
    ]);
    expect(followSnapshots).toHaveBeenCalledTimes(3);
  });

  it("sends an approval response directly to the owner that emitted the snapshot", async () => {
    const request = vi.fn(async () => ({ resultType: "success" as const }));
    const ipc = new CodexDesktopApprovalIpc({ request });

    await ipc.respond({
      ownerClientId: "actual-owner",
      method: "thread-follower-command-approval-decision",
      params: { conversationId: "thr-1", requestId: 17, decision: "accept" },
    });

    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      "thread-follower-command-approval-decision",
      { conversationId: "thr-1", requestId: 17, decision: "accept" },
      { targetClientId: "actual-owner" },
    );
  });

  it("discovers a pending desktop approval for an active mapped task", async () => {
    const request = {
      id: 17,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1", command: "pnpm test", cwd: "/repo" },
    };
    const ipc: DesktopApprovalIpc = {
      snapshot: vi.fn(async () => ({ ownerClientId: "desktop-owner", requests: [request] })),
      respond: vi.fn(async () => undefined),
    };
    const onRequest = vi.fn(async () => undefined);
    const watcher = new CodexDesktopApprovalWatcher({
      listMappings: () => [{ threadId: "thr-1" }],
      ipc,
      onRequest,
      onResolved: vi.fn(async () => undefined),
      intervalMs: 60_000,
    });

    await watcher.pollNow();

    expect(ipc.snapshot).toHaveBeenCalledWith("thr-1");
    expect(onRequest).toHaveBeenCalledWith("desktop-owner", request);
    await watcher.close();
  });

  it("uses a persistent subscription instead of repeatedly loading task history", async () => {
    const refresh = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    let emitSnapshot: ((threadId: string, snapshot: { ownerClientId: string; requests: Array<{
      id: number;
      method: "item/commandExecution/requestApproval";
      params: { threadId: string; turnId: string };
    }> }) => Promise<void>) | undefined;
    const subscribe = vi.fn(async (input: { onSnapshot: typeof emitSnapshot }) => {
      emitSnapshot = input.onSnapshot;
      return { refresh, close };
    });
    const ipc: DesktopApprovalIpc = {
      snapshot: vi.fn(async () => { throw new Error("history polling must not run"); }),
      subscribe: subscribe as DesktopApprovalIpc["subscribe"],
      respond: vi.fn(async () => undefined),
    };
    const onRequest = vi.fn(async () => undefined);
    const watcher = new CodexDesktopApprovalWatcher({
      listMappings: () => [{ threadId: "thr-1" }],
      ipc,
      onRequest,
      onResolved: vi.fn(async () => undefined),
    });

    await watcher.start();
    await emitSnapshot?.("thr-1", {
      ownerClientId: "desktop-owner",
      requests: [{ id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1" } }],
    });
    await watcher.pollNow();

    expect(subscribe).toHaveBeenCalledOnce();
    expect(ipc.snapshot).not.toHaveBeenCalled();
    expect(onRequest).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    await watcher.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("discovers many mapped tasks in one IPC batch without waiting on unowned tasks", async () => {
    const request = { id: 31, method: "item/fileChange/requestApproval" as const, params: { threadId: "thr-owned", turnId: "turn-1" } };
    const snapshotMany = vi.fn(async () => new Map([
      ["thr-owned", { ownerClientId: "desktop-owner", requests: [request] }],
    ]));
    const ipc = {
      snapshot: vi.fn(async () => { throw new Error("single discovery must not be used"); }),
      snapshotMany,
      respond: vi.fn(async () => undefined),
    };
    const onRequest = vi.fn(async () => undefined);
    const watcher = new CodexDesktopApprovalWatcher({
      listMappings: () => [{ threadId: "thr-unowned" }, { threadId: "thr-owned" }],
      ipc,
      onRequest,
      onResolved: vi.fn(async () => undefined),
    });

    await watcher.pollNow();

    expect(snapshotMany).toHaveBeenCalledWith(["thr-unowned", "thr-owned"]);
    expect(ipc.snapshot).not.toHaveBeenCalled();
    expect(onRequest).toHaveBeenCalledWith("desktop-owner", request);
    await watcher.close();
  });

  it.each([
    ["item/commandExecution/requestApproval", { decision: "accept" }, "thread-follower-command-approval-decision", { conversationId: "thr-1", requestId: 7, decision: "accept" }],
    ["item/fileChange/requestApproval", { decision: "decline" }, "thread-follower-file-approval-decision", { conversationId: "thr-1", requestId: 7, decision: "decline" }],
    ["item/permissions/requestApproval", { permissions: { network: true }, scope: "turn" }, "thread-follower-permissions-request-approval-response", { conversationId: "thr-1", requestId: 7, response: { permissions: { network: true }, scope: "turn" } }],
  ] as const)("returns %s decisions to the exact desktop owner", async (method, response, followerMethod, params) => {
    const ipc: DesktopApprovalIpc = {
      snapshot: vi.fn(async () => ({ ownerClientId: "desktop-owner", requests: [] })),
      respond: vi.fn(async () => undefined),
    };
    const responder = new CodexDesktopApprovalResponder({ ownerClientId: "desktop-owner", ipc });
    responder.register({ id: 7, method, params: { threadId: "thr-1", turnId: "turn-1" } });

    await responder.respondToApprovalAsync(7, response);

    expect(ipc.respond).toHaveBeenCalledWith({
      ownerClientId: "desktop-owner",
      method: followerMethod,
      params,
    });
  });

  it("fails safely when the desktop owner changed before the response", async () => {
    const ipc: DesktopApprovalIpc = {
      snapshot: vi.fn(async () => ({ ownerClientId: "desktop-owner", requests: [] })),
      respond: vi.fn(async () => { throw Object.assign(new Error("desktop owner changed"), { code: "desktop_owner_changed" }); }),
    };
    const responder = new CodexDesktopApprovalResponder({ ownerClientId: "desktop-owner", ipc });
    responder.register({ id: "req-1", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1" } });

    await expect(responder.respondToApprovalAsync("req-1", { decision: "accept" })).rejects.toMatchObject({
      code: "json_rpc_write_deterministic",
    });
  });

  it("reports a request as resolved only after it is absent from two consecutive snapshots", async () => {
    const request = { id: 17, method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1" } };
    const ipc: DesktopApprovalIpc = {
      snapshot: vi.fn()
        .mockResolvedValueOnce({ ownerClientId: "desktop-owner", requests: [request] })
        .mockResolvedValueOnce({ ownerClientId: "desktop-owner", requests: [] })
        .mockResolvedValueOnce({ ownerClientId: "desktop-owner", requests: [] }),
      respond: vi.fn(async () => undefined),
    };
    const onResolved = vi.fn(async () => undefined);
    const watcher = new CodexDesktopApprovalWatcher({
      listMappings: () => [{ threadId: "thr-1" }],
      ipc,
      onRequest: vi.fn(async () => undefined),
      onResolved,
    });

    await watcher.pollNow();
    await watcher.pollNow();
    expect(onResolved).not.toHaveBeenCalled();
    await watcher.pollNow();

    expect(onResolved).toHaveBeenCalledWith("desktop-owner", 17);
    await watcher.close();
  });
});
