import { describe, expect, it, vi } from "vitest";

import {
  CodexDesktopApprovalIpc,
  CodexDesktopApprovalResponder,
  CodexDesktopApprovalWatcher,
  MAX_SNAPSHOT_FRAME_BYTES,
  type DesktopApprovalIpc,
} from "../src/codex-desktop-approvals.js";

describe("Codex desktop approval IPC", () => {
  it("accepts the desktop's large conversation snapshot envelope", () => {
    // Real long-running Codex tasks can carry a snapshot above 30 MiB before
    // the small pending approval request at the end of the state object.
    expect(MAX_SNAPSHOT_FRAME_BYTES).toBeGreaterThan(32 * 1_048_576);
    expect(MAX_SNAPSHOT_FRAME_BYTES).toBeLessThanOrEqual(64 * 1_048_576);
  });

  it("collects approval snapshots through one shared follower connection", async () => {
    // Break caught: opening one follower socket per mapped task overloads the
    // desktop IPC router, so most approval snapshots disappear from a batch.
    const discoverOwners = vi.fn(async () => new Map([
      ["thr-1", "desktop-owner"],
      ["thr-2", "desktop-owner"],
    ]));
    const followSnapshots = vi.fn(async () => new Map([
      ["thr-1", [{
        id: 17,
        method: "item/commandExecution/requestApproval" as const,
        params: { threadId: "thr-1", turnId: "turn-1" },
      }]],
      ["thr-2", []],
    ]));
    const ipc = new CodexDesktopApprovalIpc({ discoverOwners, followSnapshots });

    await expect(ipc.snapshotMany(["thr-1", "thr-2"])).resolves.toEqual(new Map([
      ["thr-1", { ownerClientId: "desktop-owner", requests: [{
        id: 17,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr-1", turnId: "turn-1" },
      }] }],
      ["thr-2", { ownerClientId: "desktop-owner", requests: [] }],
    ]));
    expect(discoverOwners).toHaveBeenCalledOnce();
    expect(followSnapshots).toHaveBeenCalledOnce();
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
