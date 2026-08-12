import { SyncStore } from "@codex-feishu/core/store";
import { JsonRpcWriteAmbiguousError } from "@codex-feishu/codex/json-rpc-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApprovalManager, normalizedOperationFingerprint, requireSecondConfirmation, toTurnPolicy } from "../src/approvals.js";

const stores: SyncStore[] = [];

function store(): SyncStore {
  const value = SyncStore.open(":memory:");
  stores.push(value);
  value.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: "/repo" });
  value.saveProjectPolicy({ projectKey: "project-1", accessMode: "workspace-write" });
  return value;
}

afterEach(() => {
  for (const value of stores.splice(0)) value.close();
});

describe("project permission modes", () => {
  it("maps every persisted mode to its exact App Server sandbox and approval policy", () => {
    // Break caught: a lower project mode accidentally receiving danger-full-access or an incorrect approval policy.
    expect(toTurnPolicy("read-only", "/repo")).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly", networkAccess: false } });
    expect(toTurnPolicy("workspace-write", "/repo")).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo"], networkAccess: false } });
    expect(toTurnPolicy("full-access", "/repo")).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "dangerFullAccess" } });
    expect(requireSecondConfirmation("workspace-write", "full-access")).toBe(true);
    expect(requireSecondConfirmation("full-access", "workspace-write")).toBe(false);
  });
});

describe("fallback approval-rule fingerprints", () => {
  it("hashes an exact canonical operation and never returns its path or secret", () => {
    // Break caught: a fallback rule matching changed parameters or storing sensitive operation text.
    const original = normalizedOperationFingerprint({ projectKey: "/Users/alice/repo", scope: "project", cwd: "/Users/alice/repo", command: ["TOKEN=top-secret", "pnpm", "test", "/Users/alice/repo/a.ts"] });
    const same = normalizedOperationFingerprint({ projectKey: "/Users/alice/repo", scope: "project", cwd: "/Users/alice/repo", command: ["TOKEN=top-secret", "pnpm", "test", "/Users/alice/repo/a.ts"] });
    const changed = normalizedOperationFingerprint({ projectKey: "/Users/alice/repo", scope: "project", cwd: "/Users/alice/repo", command: ["TOKEN=top-secret", "pnpm", "test", "/Users/alice/repo/b.ts"] });
    const differentCwd = normalizedOperationFingerprint({ projectKey: "/Users/alice/repo", scope: "project", cwd: "/Users/alice/other", command: ["TOKEN=top-secret", "pnpm", "test", "/Users/alice/repo/a.ts"] });
    const normalizedCwd = normalizedOperationFingerprint({ projectKey: "/Users/alice/repo", scope: "project", cwd: "/Users/alice/tmp/../repo", command: ["TOKEN=top-secret", "pnpm", "test", "/Users/alice/repo/a.ts"] });
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(original).toBe(same);
    expect(original).not.toBe(changed);
    expect(original).not.toBe(differentCwd);
    expect(original).toBe(normalizedCwd);
    expect(original).not.toContain("top-secret");
    expect(original).not.toContain("/Users/alice");
  });

  it.runIf(process.platform !== "win32")("preserves POSIX case when canonicalizing a double-slash cwd", () => {
    // Break caught: a POSIX path being interpreted as a case-insensitive
    // Windows UNC path and colliding with a different effective directory.
    const upper = normalizedOperationFingerprint({ projectKey: "project-1", scope: "project", cwd: "//CaseSensitive/Repo", command: ["pnpm test"] });
    const lower = normalizedOperationFingerprint({ projectKey: "project-1", scope: "project", cwd: "//casesensitive/repo", command: ["pnpm test"] });
    expect(upper).not.toBe(lower);
  });
});

describe("ApprovalManager", () => {
  it("derives safe v2 capabilities from generated-shaped requests without availableDecisions", async () => {
    // Break caught: real generated protocol payloads producing a non-actionable pending approval.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "req-generated", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "secret=abc pnpm test /private/repo", cwd: "/private/repo", reason: "run secret=abc", commandActions: null,
      proposedExecpolicyAmendment: ["pnpm", "test"], proposedNetworkPolicyAmendments: null, environmentId: null, networkApprovalContext: null,
    } });
    const actions = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: { decision?: string } }> }) => element.actions ?? []).map((button) => button.value.decision);
    expect(actions).toEqual(["allow-once", "always-allow", "deny", "cancel"]);
    expect(JSON.stringify(sendCard.mock.calls[0]?.[0].card)).not.toContain("/private/repo");
    expect(JSON.stringify(sendCard.mock.calls[0]?.[0].card)).not.toContain("secret=abc");
  });

  it("derives generated file and permissions capability matrices without wire extras", async () => {
    // Break caught: a generated v2 file/permissions request leaving the App Server request unresolved.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "file-generated", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1, reason: null, grantRoot: null } });
    await manager.onNotification({ id: "perm-generated", method: "item/permissions/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-2", environmentId: null, startedAtMs: 1, cwd: "/repo", reason: null, permissions: { network: null, fileSystem: null } } });
    const buttons = (call: number) => sendCard.mock.calls[call]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: { decision?: string } }> }) => element.actions ?? []).map((button) => button.value.decision);
    expect(buttons(0)).toEqual(["allow-once", "allow-session", "deny", "cancel"]);
    expect(buttons(1)).toEqual(["allow-once", "allow-session", "deny", "cancel"]);
  });

  it("supports legacy exec and patch approvals using conversation and call context", async () => {
    // Break caught: an admitted legacy generated approval hanging without a card or returning a v2-shaped response.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    await manager.onNotification({ id: 7, method: "execCommandApproval", params: {
      conversationId: "thr-1", callId: "call-1", approvalId: null, command: ["pnpm", "test"], cwd: "/repo", reason: null, parsedCmd: [],
    } });
    const allow = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: allow })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledWith(7, { decision: "approved" });

    await manager.onNotification({ id: "patch", method: "applyPatchApproval", params: {
      conversationId: "thr-1", callId: "call-2", fileChanges: {}, reason: null, grantRoot: null,
    } });
    const cancel = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "cancel")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: cancel });
    expect(respondToApproval).toHaveBeenLastCalledWith("patch", { decision: "abort" });
  });

  it("restores a deterministic response-write failure to pending for the same callback retry", async () => {
    // Break caught: a synchronous JSON-RPC write error permanently consuming an approval button.
    const value = store();
    const respondToApproval = vi.fn().mockImplementationOnce(() => { throw Object.assign(new Error("invalid response"), { code: -32602 }); });
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "retry", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).rejects.toThrow("invalid response");
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledTimes(2);
  });

  it("makes an ambiguous response-write failure require confirmation and refuses concurrent replay", async () => {
    // Break caught: a broken transport allowing an unknown approval outcome to be retried or sent twice.
    const value = store();
    const respondToApproval = vi.fn(() => { throw new JsonRpcWriteAmbiguousError("broken pipe"); });
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "ambiguous", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).rejects.toThrow("broken pipe");
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(respondToApproval).toHaveBeenCalledOnce();
  });

  it("keeps typed numeric and string request IDs distinct", async () => {
    // Break caught: JSON-RPC request ID `7` and `"7"` sharing an approval callback identity.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    for (const id of [7, "7"] as const) await manager.onNotification({ id, method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: `item-${id}`, startedAtMs: 1 } });
    const firstAction = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    const secondAction = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: firstAction });
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: secondAction });
    expect(respondToApproval).toHaveBeenNthCalledWith(1, 7, { decision: "accept" });
    expect(respondToApproval).toHaveBeenNthCalledWith(2, "7", { decision: "accept" });
  });

  it("namespaces equal request IDs by App Server connection and rejects a stale prior-generation card", async () => {
    // Break caught: JSON-RPC request ids restarting at the same value causing
    // an old durable fence to suppress the new card, or an old card to resolve
    // the new connection's server request. Reusing the nonce makes generation
    // binding—not random chance—the boundary under test.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const firstRespond = vi.fn();
    const notification = { id: "connection-local-id", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
    } };
    const first = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: firstRespond }, sendCard,
      approvalConnectionId: "generation-old", randomId: () => "shared-nonce", now: () => 100,
    });
    await first.onNotification(notification);
    await first.onNotification(notification);
    expect(sendCard).toHaveBeenCalledOnce();
    const staleAction = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: Record<string, unknown> }> }) => element.actions ?? [])
      .find((button) => button.value.decision === "allow-once")?.value;
    expect(JSON.stringify(staleAction)).not.toContain("generation-old");

    const secondRespond = vi.fn();
    const second = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: secondRespond }, sendCard,
      approvalConnectionId: "generation-new", randomId: () => "shared-nonce", now: () => 101,
    });
    await second.onNotification(notification);
    expect(sendCard).toHaveBeenCalledTimes(2);
    const currentAction = sendCard.mock.calls[1]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: Record<string, unknown> }> }) => element.actions ?? [])
      .find((button) => button.value.decision === "allow-once")?.value;
    expect(JSON.stringify(currentAction)).not.toContain("generation-new");

    await expect(second.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: staleAction })).resolves.toEqual({ accepted: false, reason: "mismatch" });
    expect(secondRespond).not.toHaveBeenCalled();
    await expect(second.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: currentAction })).resolves.toEqual({ accepted: true });
    expect(secondRespond).toHaveBeenCalledWith("connection-local-id", { decision: "accept" });
    expect(firstRespond).not.toHaveBeenCalled();
    expect(value.findOutboundIntent("feishu-approval:generation-old:string:connection-local-id")?.state).toBe("needs_confirmation");
    expect(value.findOutboundIntent("feishu-approval:generation-new:string:connection-local-id")?.state).toBe("completed");
  });

  it("marks a response-written bookkeeping remainder needs-confirmation on connection close", async () => {
    // Break caught: a successful App Server response whose durable completion
    // failed remaining pending after the owning connection closes.
    const value = store();
    const complete = vi.spyOn(value, "completeOutboundIntent").mockImplementation(() => { throw new Error("disk full after response"); });
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard,
      approvalConnectionId: "close-repair-generation", now: () => 100,
    });
    await manager.onNotification({ id: "close-repair", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? [])
      .find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    expect(value.findOutboundIntent("feishu-approval:close-repair-generation:string:close-repair")?.state).toBe("pending");
    complete.mockRestore();

    manager.close();

    expect(value.findOutboundIntent("feishu-approval:close-repair-generation:string:close-repair")?.state).toBe("needs_confirmation");
  });

  it("marks a card-send remainder needs-confirmation on connection close", async () => {
    // Break caught: deleting failed card state from memory while leaving its
    // old-generation durable intent pending across a clean shutdown.
    const value = store();
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard: vi.fn(async () => { throw new Error("card unavailable"); }),
      approvalConnectionId: "close-card-generation", now: () => 100,
    });
    await expect(manager.onNotification({ id: "close-card", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1,
    } })).rejects.toThrow("card unavailable");
    expect(value.findOutboundIntent("feishu-approval:close-card-generation:string:close-card")?.state).toBe("pending");

    manager.close();

    expect(value.findOutboundIntent("feishu-approval:close-card-generation:string:close-card")?.state).toBe("needs_confirmation");
  });

  it("never reopens an approval after a successful async response write when bookkeeping fails", async () => {
    // Break caught: an audit/intent failure causing a second App Server response after bytes were already written.
    const value = store();
    const complete = vi.spyOn(value, "completeOutboundIntent").mockImplementation(() => { throw new Error("disk full after response"); });
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, approvalConnectionId: "bookkeeping-generation", now: () => 100 });
    await manager.onNotification({ id: "bookkeeping", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
    complete.mockRestore();
    new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync: vi.fn(async () => undefined) }, sendCard: vi.fn(async () => undefined), approvalConnectionId: "bookkeeping-generation", now: () => 101 });
    expect(value.findOutboundIntent("feishu-approval:bookkeeping-generation:string:bookkeeping")?.state).toBe("needs_confirmation");
  });

  it("keeps a successful response terminal when only audit persistence fails", async () => {
    // Break caught: audit outage reauthorizing an already-written JSON-RPC approval on replay.
    const value = store();
    const audit = vi.spyOn(value, "appendAuditEvent").mockImplementation(() => { throw new Error("audit unavailable"); });
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "audit-fail", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
    audit.mockRestore();
  });
  it("consumes an approval callback once and returns the exact one-time JSON-RPC response", async () => {
    // Break caught: replayed Feishu buttons causing two App Server approvals, or allow-once becoming a session grant.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });

    await manager.onNotification({
      id: "req-1", method: "item/commandExecution/requestApproval", params: {
        threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
        command: "pnpm test", commandActions: [{ type: "unknown", command: "pnpm test" }],
        availableDecisions: ["accept", "acceptForSession", "decline"], proposedExecpolicyAmendment: null,
      },
    });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? [])
      .find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;

    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(respondToApproval).toHaveBeenCalledOnce();
    expect(respondToApproval).toHaveBeenCalledWith("req-1", { decision: "accept" });
  });

  it("rejects another user, another chat, expired callbacks, and permission widening without answering App Server", async () => {
    // Break caught: a forwarded card callback crossing ownership/chat/expiry boundaries or granting a permission absent from the request.
    const value = store();
    let now = 100;
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => now, approvalTtlMs: 10 });
    await manager.onNotification({
      id: "req-p", method: "item/permissions/requestApproval", params: {
        threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
        permissions: { network: { enabled: true }, fileSystem: null }, availableDecisions: ["acceptForSession"],
      },
    });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? [])
      .find((button: { value: { decision?: string } }) => button.value.decision === "allow-session")?.value as Record<string, unknown>;
    await expect(manager.onCardAction({ operatorOpenId: "ou-other", chatId: "oc-1", action })).resolves.toMatchObject({ accepted: false });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-other", action })).resolves.toMatchObject({ accepted: false });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: { ...action, permissions: { network: { enabled: true }, fileSystem: { read: ["/etc"], write: null } } } })).resolves.toMatchObject({ accepted: false });
    now = 110;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: false, reason: "expired" });
    expect(respondToApproval).not.toHaveBeenCalled();
  });

  it("uses scope session and exactly the requested built-in permission subset for session grants", async () => {
    // Break caught: a session approval widening the profile or using a persistent/non-session scope.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "req-session", method: "item/permissions/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      permissions: { network: { enabled: true }, fileSystem: null }, availableDecisions: ["acceptForSession"],
    } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? [])
      .find((button: { value: { decision?: string } }) => button.value.decision === "allow-session")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledWith("req-session", {
      permissions: { network: { enabled: true } }, scope: "session",
    });
  });

  it("offers durable command approval only with its proposed exec policy amendment", async () => {
    // Break caught: an always-allow action becoming available without the exact server-proposed safe rule.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "req-rule", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      availableDecisions: ["acceptWithExecpolicyAmendment"], proposedExecpolicyAmendment: ["pnpm", "test"],
    } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? [])
      .find((button: { value: { decision?: string } }) => button.value.decision === "always-allow")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledWith("req-rule", {
      decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm", "test"] } },
    });
  });

  it("saves and exactly reuses a local always-allow rule without claiming an App Server amendment", async () => {
    // Break caught: a local exact rule widening to another command/path/project or returning amendment-shaped protocol data.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    const notification = (id: string, command = "pnpm test /repo/a.ts", cwd = "/repo") => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command, cwd, proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("exact-1"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    expect(respondToApproval).toHaveBeenLastCalledWith("exact-1", { decision: "accept" });
    await manager.onNotification(notification("exact-2"));
    expect(respondToApproval).toHaveBeenLastCalledWith("exact-2", { decision: "accept" });
    expect(sendCard).toHaveBeenCalledOnce();
    await manager.onNotification(notification("near-miss", "pnpm test /repo/b.ts"));
    expect(sendCard).toHaveBeenCalledTimes(2);
    await manager.onNotification(notification("different-cwd", "pnpm test relative.ts", "/other"));
    expect(sendCard).toHaveBeenCalledTimes(3);
    value.bindThreadChat({ threadId: "thr-2", chatId: "oc-2", projectKey: "project-2", cwd: "/repo2" });
    value.saveProjectPolicy({ projectKey: "project-2", accessMode: "workspace-write" });
    await manager.onNotification({ ...notification("other-project"), params: { ...notification("other-project").params, threadId: "thr-2", turnId: "turn-2" } });
    expect(sendCard).toHaveBeenCalledTimes(4);
  });

  it("rechecks an exact rule against the current protocol capabilities before auto-allowing", async () => {
    // Break caught: a prior local rule emitting `accept` when this request's explicit wire capability no longer allows it.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    const first = { id: "exact-capability-1", method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "one", startedAtMs: 1, command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null } };
    await manager.onNotification(first);
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await manager.onNotification({ ...first, id: "exact-capability-no-accept", params: { ...first.params, itemId: "two", availableDecisions: ["decline", "cancel"] } });
    expect(respondToApproval).toHaveBeenCalledTimes(1);
    const choices = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: { decision?: string } }> }) => element.actions ?? []).map((button) => button.value.decision);
    expect(choices).toEqual(["deny", "cancel"]);
  });

  it("does not reuse an exact rule when only cwd differs for a relative command", async () => {
    // Break caught: a relative path command approved in one cwd being replayed from another project context.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    const notification = (id: string, cwd: string) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command: "pnpm test relative.ts", cwd, proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("cwd-one", "/repo"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await manager.onNotification(notification("cwd-two", "/other"));
    expect(respondToApproval).toHaveBeenCalledOnce();
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: "generated v2",
      notification: (id: string, threadId: string, turnId: string) => ({
        id,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: id, startedAtMs: 1, command: "pnpm test relative.ts", proposedExecpolicyAmendment: null },
      }),
    },
    {
      label: "generated v2 with null cwd",
      notification: (id: string, threadId: string, turnId: string) => ({
        id,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: id, startedAtMs: 1, command: "pnpm test relative.ts", cwd: null, proposedExecpolicyAmendment: null },
      }),
    },
    {
      label: "legacy",
      notification: (id: string, threadId: string, turnId: string) => ({
        id,
        method: "execCommandApproval",
        params: { conversationId: threadId, callId: turnId, approvalId: null, command: ["pnpm", "test", "relative.ts"], reason: null, parsedCmd: [] },
      }),
    },
  ])("uses the exact active mapping cwd for a $label request that omits cwd", async ({ notification }) => {
    // Break caught: cwd-less requests sharing a fixed unknown-cwd fingerprint
    // across two active mappings whose relative commands resolve differently.
    const value = store();
    value.bindThreadChat({ threadId: "thr-2", chatId: "oc-2", projectKey: "project-1", cwd: "/other" });
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });

    await manager.onNotification(notification("mapping-cwd-save", "thr-1", "turn-1"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? [])
      .find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: true });

    await manager.onNotification(notification("mapping-cwd-same", "thr-1", "turn-2"));
    expect(respondToApproval).toHaveBeenCalledTimes(2);
    expect(sendCard).toHaveBeenCalledOnce();

    await manager.onNotification(notification("mapping-cwd-other", "thr-2", "turn-3"));
    expect(respondToApproval).toHaveBeenCalledTimes(2);
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it("keeps local exact approval unavailable without a trusted cwd but preserves a safe protocol amendment", async () => {
    // Break caught: an unknown cwd rendering/saving a local permanent rule or
    // matching that rule later through one shared unknown-cwd hash.
    const value = SyncStore.open(":memory:");
    stores.push(value);
    value.bindThreadChat({ threadId: "thr-no-cwd", chatId: "oc-no-cwd", projectKey: "project-no-cwd" });
    value.saveProjectPolicy({ projectKey: "project-no-cwd", accessMode: "workspace-write" });
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    const request = (id: string, proposedExecpolicyAmendment: unknown = null) => ({
      id,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr-no-cwd", turnId: `turn-${id}`, itemId: id, startedAtMs: 1, command: "pnpm test relative.ts", proposedExecpolicyAmendment },
    });

    await manager.onNotification(request("unknown-one"));
    const firstButtons = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: Record<string, unknown> }> }) => element.actions ?? []);
    expect(firstButtons.map((button) => button.value.decision)).not.toContain("always-allow-exact");
    const forgedExact = { ...firstButtons.find((button) => button.value.decision === "allow-once")?.value, decision: "always-allow-exact" };
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-no-cwd", action: forgedExact })).resolves.toEqual({ accepted: false, reason: "unsupported" });
    expect(respondToApproval).not.toHaveBeenCalled();

    await manager.onNotification(request("unknown-two"));
    expect(sendCard).toHaveBeenCalledTimes(2);
    expect(respondToApproval).not.toHaveBeenCalled();

    await manager.onNotification(request("protocol-rule", ["pnpm", "test"]));
    const protocolAction = sendCard.mock.calls[2]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: Record<string, unknown> }> }) => element.actions ?? [])
      .find((button) => button.value.decision === "always-allow")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-no-cwd", action: protocolAction })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledWith("protocol-rule", {
      decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm", "test"] } },
    });
  });

  it.each(process.platform === "win32"
    ? ["", "relative/repo", "C:relative\\repo", "\\root-relative"]
    : ["", "relative/repo", "C:/repo", "\\tmp\\repo"]
  )("does not replace an explicit untrusted cwd %j with the mapped cwd", async (cwd) => {
    // Break caught: empty or relative request cwd silently falling back to a
    // mapped directory and enabling a local exact rule for untrusted context.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, now: () => 100 });
    await manager.onNotification({ id: `untrusted-${cwd}`, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test relative.ts", cwd, proposedExecpolicyAmendment: null,
    } });
    const decisions = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap((element: { actions?: Array<{ value: { decision?: string } }> }) => element.actions ?? [])
      .map((button) => button.value.decision);
    expect(decisions).not.toContain("always-allow-exact");
  });

  it("keeps an auto exact-rule request interactive after a deterministic write failure", async () => {
    // Break caught: an exact-rule auto response failing before write and leaving no card for a safe retry.
    const value = store();
    const respondToApprovalAsync = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("serialization rejected"))
      .mockResolvedValueOnce(undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, now: () => 100 });
    const notification = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("auto-rule-one"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await manager.onNotification(notification("auto-rule-two"));
    expect(sendCard).toHaveBeenCalledTimes(2);
    const allowOnce = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: allowOnce })).resolves.toEqual({ accepted: true });
    expect(respondToApprovalAsync).toHaveBeenCalledTimes(3);
  });

  it("does not re-authorize an auto exact rule after response success but bookkeeping failure", async () => {
    // Break caught: an auto-approved response being sent again when post-write completion needs repair or after restart.
    const value = store();
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, approvalConnectionId: "repair-generation", now: () => 100 });
    const notification = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("repair-rule"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap((element: { actions?: Array<{ value: unknown }> }) => element.actions ?? []).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    const complete = vi.spyOn(value, "completeOutboundIntent").mockImplementation(() => { throw new Error("disk full after write"); });
    const auto = notification("repair-auto");
    await manager.onNotification(auto);
    await manager.onNotification(auto);
    expect(respondToApprovalAsync).toHaveBeenCalledTimes(2);
    complete.mockRestore();
    const restarted = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, approvalConnectionId: "repair-generation", now: () => 101 });
    await restarted.onNotification(auto);
    expect(respondToApprovalAsync).toHaveBeenCalledTimes(2);
    expect(value.findOutboundIntent("feishu-approval:repair-generation:string:repair-auto")?.state).toBe("needs_confirmation");
  });

  it("requires a matching 60-second challenge before escalating a project to full access but lowers immediately", async () => {
    // Break caught: one click escalating a project to danger-full-access, or a stale/different challenge changing policy.
    const value = store();
    let now = 100;
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, now: () => now, randomId: () => "challenge-1" });
    const prompt = await manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "full-access" });
    expect(prompt).toEqual({ accepted: true, needsConfirmation: true, challengeId: "challenge-1" });
    expect(value.findProjectPolicy("project-1")?.accessMode).toBe("workspace-write");
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: { action: "project-mode-confirm", challengeId: "different", nonce: "challenge-1", threadId: "thr-1", projectRef: "project:a33e35d302125bbd8e647043a4025b29f659aad51c4a80d6244a45fabcdcd235", targetMode: "full-access" } })).resolves.toMatchObject({ accepted: false });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: { action: "project-mode-confirm", challengeId: "challenge-1", nonce: "challenge-1", threadId: "thr-1", projectRef: "project:a33e35d302125bbd8e647043a4025b29f659aad51c4a80d6244a45fabcdcd235", targetMode: "full-access" } })).resolves.toEqual({ accepted: true });
    expect(value.findProjectPolicy("project-1")?.accessMode).toBe("full-access");
    await expect(manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "read-only" })).resolves.toEqual({ accepted: true, needsConfirmation: false });
    expect(value.findProjectPolicy("project-1")?.accessMode).toBe("read-only");
    now = 200;
  });

  it("revokes an outstanding full-access challenge on a later downgrade", async () => {
    // Break caught: an old full-access card elevating a project after its user selected a lower mode.
    const value = store();
    const ids = ["challenge-old", "nonce-old"];
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard: vi.fn(async () => undefined), now: () => 100, randomId: () => ids.shift() ?? "extra" });
    await manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "full-access" });
    await manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "read-only" });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: { action: "project-mode-confirm", challengeId: "challenge-old", nonce: "nonce-old", threadId: "thr-1", projectRef: "project:a33e35d302125bbd8e647043a4025b29f659aad51c4a80d6244a45fabcdcd235", targetMode: "full-access" } })).resolves.toMatchObject({ accepted: false });
    expect(value.findProjectPolicy("project-1")?.accessMode).toBe("read-only");
  });

  it("accepts only the latest challenge once and rechecks its base policy", async () => {
    // Break caught: challenge generations being interchangeable or concurrent confirmation writing full access twice.
    const value = store();
    const ids = ["challenge-1", "nonce-1", "challenge-2", "nonce-2"];
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard: vi.fn(async () => undefined), now: () => 100, randomId: () => ids.shift() ?? "extra" });
    await manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "full-access" });
    await manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "full-access" });
    const old = { action: "project-mode-confirm", challengeId: "challenge-1", nonce: "nonce-1", threadId: "thr-1", projectRef: "project:a33e35d302125bbd8e647043a4025b29f659aad51c4a80d6244a45fabcdcd235", targetMode: "full-access" };
    const latest = { action: "project-mode-confirm", challengeId: "challenge-2", nonce: "nonce-2", threadId: "thr-1", projectRef: "project:a33e35d302125bbd8e647043a4025b29f659aad51c4a80d6244a45fabcdcd235", targetMode: "full-access" };
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: old })).resolves.toMatchObject({ accepted: false });
    await expect(Promise.all([manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: latest }), manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: latest })])).resolves.toEqual([{ accepted: true }, { accepted: false, reason: "unresolved" }]);
  });
});
