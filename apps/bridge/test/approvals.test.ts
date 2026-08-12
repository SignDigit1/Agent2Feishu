import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApprovalManager, requireSecondConfirmation, toTurnPolicy } from "../src/approvals.js";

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

describe("ApprovalManager", () => {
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
      permissions: { network: { enabled: true }, fileSystem: null }, scope: "session",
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

  it("requires a matching 60-second challenge before escalating a project to full access but lowers immediately", async () => {
    // Break caught: one click escalating a project to danger-full-access, or a stale/different challenge changing policy.
    const value = store();
    let now = 100;
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, now: () => now, randomId: () => "challenge-1" });
    const prompt = await manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "full-access" });
    expect(prompt).toEqual({ accepted: true, needsConfirmation: true, challengeId: "challenge-1" });
    expect(value.findProjectPolicy("project-1")?.accessMode).toBe("workspace-write");
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: { action: "project-mode-confirm", challengeId: "different", nonce: "challenge-1", threadId: "thr-1", projectKey: "project-1", targetMode: "full-access" } })).resolves.toMatchObject({ accepted: false });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: { action: "project-mode-confirm", challengeId: "challenge-1", nonce: "challenge-1", threadId: "thr-1", projectKey: "project-1", targetMode: "full-access" } })).resolves.toEqual({ accepted: true });
    expect(value.findProjectPolicy("project-1")?.accessMode).toBe("full-access");
    await expect(manager.requestProjectModeChange({ operatorOpenId: "ou-owner", chatId: "oc-1", threadId: "thr-1", targetMode: "read-only" })).resolves.toEqual({ accepted: true, needsConfirmation: false });
    expect(value.findProjectPolicy("project-1")?.accessMode).toBe("read-only");
    now = 200;
  });
});
