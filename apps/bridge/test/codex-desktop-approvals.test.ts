import { describe, expect, it, vi } from "vitest";

import {
  APPROVAL_FOLLOW_SETTLE_MS,
  APPROVAL_SNAPSHOT_TIMEOUT_MS,
  CodexDesktopApprovalIpc,
  CodexDesktopApprovalResponder,
  CodexDesktopApprovalWatcher,
  buildDesktopApprovalSnapshotMessages,
  MAX_SNAPSHOT_FRAME_BYTES,
  type DesktopApprovalIpc,
} from "../src/codex-desktop-approvals.js";

describe("Codex desktop approval IPC", () => {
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

  it("accepts the desktop's large conversation snapshot envelope", () => {
    // Real long-running Codex tasks can carry a snapshot above 30 MiB before
    // the small pending approval request at the end of the state object.
    expect(MAX_SNAPSHOT_FRAME_BYTES).toBeGreaterThan(32 * 1_048_576);
    expect(MAX_SNAPSHOT_FRAME_BYTES).toBeLessThanOrEqual(64 * 1_048_576);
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
      shouldInspect: async () => true,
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

  it("does not inspect mapped tasks that are not waiting on approval", async () => {
    const ipc: DesktopApprovalIpc = {
      snapshot: vi.fn(async () => ({ ownerClientId: "desktop-owner", requests: [] })),
      respond: vi.fn(async () => undefined),
    };
    const watcher = new CodexDesktopApprovalWatcher({
      listMappings: () => [{ threadId: "thr-idle" }],
      shouldInspect: async () => false,
      ipc,
      onRequest: vi.fn(async () => undefined),
      onResolved: vi.fn(async () => undefined),
    });

    await watcher.pollNow();

    expect(ipc.snapshot).not.toHaveBeenCalled();
    await watcher.close();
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
      shouldInspect: async () => true,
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

  it("reports a request as resolved after it disappears from a later snapshot", async () => {
    const request = { id: 17, method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1" } };
    const ipc: DesktopApprovalIpc = {
      snapshot: vi.fn()
        .mockResolvedValueOnce({ ownerClientId: "desktop-owner", requests: [request] })
        .mockResolvedValueOnce({ ownerClientId: "desktop-owner", requests: [] }),
      respond: vi.fn(async () => undefined),
    };
    const onResolved = vi.fn(async () => undefined);
    const watcher = new CodexDesktopApprovalWatcher({
      listMappings: () => [{ threadId: "thr-1" }],
      shouldInspect: async () => true,
      ipc,
      onRequest: vi.fn(async () => undefined),
      onResolved,
    });

    await watcher.pollNow();
    await watcher.pollNow();

    expect(onResolved).toHaveBeenCalledWith("desktop-owner", 17);
    await watcher.close();
  });
});
