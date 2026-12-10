import { describe, expect, it } from "vitest";

import { reduceDesktopApprovalStreamChange } from "../src/desktop-approval-stream.js";

describe("desktop approval stream", () => {
  const first = {
    id: 7,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1" },
  };
  const second = {
    id: 8,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-2" },
  };

  it("reduces the real snapshot-to-patches sequence used by the desktop client", () => {
    const snapshot = reduceDesktopApprovalStreamChange(undefined, "owner-1", {
      type: "snapshot",
      revision: 11,
      conversationState: { id: "thr-1", requests: [first] },
    });
    expect(snapshot).toEqual({
      status: "applied",
      source: "snapshot",
      state: { ownerClientId: "owner-1", revision: 11, requests: [first] },
      requestsChanged: true,
    });
    if (snapshot.status !== "applied") throw new Error("snapshot was not applied");

    const removed = reduceDesktopApprovalStreamChange(snapshot.state, "owner-1", {
      type: "patches",
      baseRevision: 11,
      revision: 12,
      patches: [{ op: "remove", path: ["requests", 0] }],
    });
    expect(removed).toEqual({
      status: "applied",
      source: "patches",
      state: { ownerClientId: "owner-1", revision: 12, requests: [] },
      requestsChanged: true,
    });
    if (removed.status !== "applied") throw new Error("removal was not applied");

    expect(reduceDesktopApprovalStreamChange(removed.state, "owner-1", {
      type: "patches",
      baseRevision: 12,
      revision: 13,
      patches: [{ op: "add", path: ["requests", 0], value: second }],
    })).toEqual({
      status: "applied",
      source: "patches",
      state: { ownerClientId: "owner-1", revision: 13, requests: [second] },
      requestsChanged: true,
    });
  });

  it("advances unrelated revisions without emitting a duplicate approval", () => {
    const state = { ownerClientId: "owner-1", revision: 4, requests: [first] };
    expect(reduceDesktopApprovalStreamChange(state, "owner-1", {
      type: "patches",
      baseRevision: 4,
      revision: 5,
      patches: [{ op: "replace", path: ["name"], value: "renamed" }],
    })).toEqual({
      status: "applied",
      source: "patches",
      state: { ownerClientId: "owner-1", revision: 5, requests: [first] },
      requestsChanged: false,
    });
  });

  it("requests protocol resynchronization for a revision gap or unsafe request patch", () => {
    const state = { ownerClientId: "owner-1", revision: 4, requests: [first] };
    expect(reduceDesktopApprovalStreamChange(state, "owner-1", {
      type: "patches",
      baseRevision: 3,
      revision: 5,
      patches: [],
    })).toEqual({ status: "resync" });
    expect(reduceDesktopApprovalStreamChange(state, "owner-1", {
      type: "patches",
      baseRevision: 4,
      revision: 5,
      patches: [{ op: "replace", path: ["requests", "__proto__"], value: {} }],
    })).toEqual({ status: "resync" });
  });
});
