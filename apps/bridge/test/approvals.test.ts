import { mkdir, mkdtemp, realpath as filesystemRealpath, rm, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { SyncStore } from "@codex-feishu/core/store";
import { JsonRpcWriteAmbiguousError } from "@codex-feishu/codex/json-rpc-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApprovalManager, approvalGenerationRef, normalizedOperationFingerprint, requireSecondConfirmation, resolveTrustedCanonicalCwd, toTurnPolicy } from "../src/approvals.js";

const stores: SyncStore[] = [];
const temporaryDirectories: string[] = [];
const identityRealpath = async (cwd: string): Promise<string> => cwd;
const loadCoreDependency = createRequire(new URL("../../../packages/core/package.json", import.meta.url));

function cardActions(element: Record<string, unknown>): Array<{ value: Record<string, unknown> }> {
  if (Array.isArray(element.actions)) return element.actions as Array<{ value: Record<string, unknown> }>;
  if (element.tag !== "button" || !Array.isArray(element.behaviors)) return [];
  return element.behaviors
    .filter((behavior): behavior is { type: "callback"; value: Record<string, unknown> } => (
      typeof behavior === "object" && behavior !== null && behavior.type === "callback" &&
      typeof behavior.value === "object" && behavior.value !== null
    ))
    .map((behavior) => ({ value: behavior.value }));
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function store(): SyncStore {
  const value = SyncStore.open(":memory:");
  stores.push(value);
  value.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: "/repo" });
  value.saveProjectPolicy({ projectKey: "project-1", accessMode: "workspace-write" });
  return value;
}

afterEach(async () => {
  for (const value of stores.splice(0)) value.close();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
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
  it("hashes only filesystem-canonical trusted cwd values and never returns a path or secret", async () => {
    // Break caught: a fallback rule matching changed parameters or storing sensitive operation text.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-canonical-cwd-"));
    temporaryDirectories.push(root);
    await mkdir(path.join(root, "nested", "target"), { recursive: true });
    await mkdir(path.join(root, "other"));
    await symlink(path.join(root, "nested", "target"), path.join(root, "alias"), "dir");
    const canonical = await resolveTrustedCanonicalCwd(path.join(root, "nested", "target"));
    const sameAlias = await resolveTrustedCanonicalCwd(path.join(root, "alias"));
    const different = await resolveTrustedCanonicalCwd(path.join(root, "other"));
    expect(canonical).not.toBeNull();
    expect(sameAlias).not.toBeNull();
    expect(different).not.toBeNull();
    if (canonical === null || sameAlias === null || different === null) throw new Error("test setup did not resolve canonical cwd");

    const original = normalizedOperationFingerprint({ projectKey: "project-1", scope: "project", cwd: canonical, command: ["TOKEN=top-secret", "pnpm", "test", path.join(root, "a.ts")] });
    const same = normalizedOperationFingerprint({ projectKey: "project-1", scope: "project", cwd: sameAlias, command: ["TOKEN=top-secret", "pnpm", "test", path.join(root, "a.ts")] });
    const changed = normalizedOperationFingerprint({ projectKey: "project-1", scope: "project", cwd: canonical, command: ["TOKEN=top-secret", "pnpm", "test", path.join(root, "b.ts")] });
    const differentCwd = normalizedOperationFingerprint({ projectKey: "project-1", scope: "project", cwd: different, command: ["TOKEN=top-secret", "pnpm", "test", path.join(root, "a.ts")] });
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(original).toBe(same);
    expect(original).not.toBe(changed);
    expect(original).not.toBe(differentCwd);
    expect(original).not.toContain("top-secret");
    expect(original).not.toContain(root);
  });

  it("rejects an untrusted cwd at the pure synchronous fingerprint boundary", () => {
    // Break caught: a caller bypassing filesystem realpath and smuggling a
    // merely lexical absolute path into the authorization fingerprint.
    expect(() => normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", cwd: "/tmp/.." as never, command: ["pnpm test"],
    })).toThrow(/trusted canonical cwd/i);
  });
});

describe("approval generation references", () => {
  it("hashes validated opaque generation input without retaining the raw value", () => {
    const ref = approvalGenerationRef("generation:g:child");
    expect(ref).toMatch(/^approval-generation:[a-f0-9]{64}$/u);
    expect(ref).not.toContain("generation:g:child");
  });

  it.each(["", "contains space", "line\nbreak", "x".repeat(257)])("rejects an invalid generation input", (generation) => {
    expect(() => approvalGenerationRef(generation)).toThrow(/approvalConnectionId/u);
  });
});

describe("ApprovalManager", () => {
  it("replaces an accepted approval card with a non-actionable terminal card", async () => {
    // Break caught: Codex receives the approval but the Feishu card keeps its
    // live allow/deny buttons and gives no visible completion feedback.
    vi.useFakeTimers();
    try {
      const value = store();
      let callbackReturned = false;
      let visibleTitle = "等待 Codex 授权";
      const updateCard = vi.fn(async (input: { card: { header: { title: { content: string } } } }) => {
        // Feishu overwrites mutations made before the callback response has
        // returned to CardKit. This fake preserves that external behavior.
        if (callbackReturned) visibleTitle = input.card.header.title.content;
      });
      const sendCard = vi.fn(async () => ({ messageId: "om-approval", cardId: "card-approval" }));
      const manager = new ApprovalManager({
        store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
        sendCard, updateCard, now: () => 100, cardActionSettleDelayMs: 500,
      });
      await manager.onNotification({ id: "terminal-card", method: "item/fileChange/requestApproval", params: {
        threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1,
      } });
      expect(sendCard.mock.calls[0]?.[0].mentionOpenId).toBe("ou-owner");
      const action = sendCard.mock.calls[0]?.[0].card.body.elements
        .flatMap(cardActions)
        .find((button) => button.value.decision === "allow-once")?.value;

      await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
      callbackReturned = true;
      expect(updateCard).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(visibleTitle).toBe("已允许");
      expect(updateCard).toHaveBeenCalledWith({
        messageId: "om-approval",
        cardId: "card-approval",
        card: expect.objectContaining({
          header: expect.objectContaining({ title: { tag: "plain_text", content: "已允许" } }),
        }),
      });
      const updated = updateCard.mock.calls[0]?.[0].card;
      expect(updated.body.elements.some((element: Record<string, unknown>) => element.tag === "button" || element.tag === "action")).toBe(false);

      await manager.onNotification({
        method: "turn/completed",
        params: { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } },
      });
      expect(updateCard).toHaveBeenCalledOnce();
      const approved = updateCard.mock.calls[0]?.[0].card;
      expect(approved.body.elements).toContainEqual({ tag: "markdown", content: "已允许" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("automatically replaces an expired approval card without waiting for another click", async () => {
    // Break caught: an elapsed approval remains visually live forever unless
    // the owner happens to click it.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100);
      const value = store();
      const updateCard = vi.fn(async () => undefined);
      const manager = new ApprovalManager({
        store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
        sendCard: vi.fn(async () => ({ messageId: "om-expiring", cardId: "card-expiring" })), updateCard,
        now: Date.now, approvalTtlMs: 10,
      });
      await manager.onNotification({ id: "expiring-card", method: "item/fileChange/requestApproval", params: {
        threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1,
      } });

      await vi.advanceTimersByTimeAsync(10);

      expect(updateCard).toHaveBeenCalledWith({
        messageId: "om-expiring",
        cardId: "card-expiring",
        card: expect.objectContaining({
          header: expect.objectContaining({ title: { tag: "plain_text", content: "审批已失效" } }),
        }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not block startup trying to repair a very old approval card", async () => {
    const value = store();
    const updateCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value,
      ownerOpenId: "ou-owner",
      codex: { respondToApproval: vi.fn() },
      sendCard: vi.fn(async () => ({ messageId: "om-old", cardId: "card-old" })),
      updateCard,
      approvalConnectionId: "old-card-startup-repair",
      now: () => 100,
      approvalTtlMs: 10,
    });
    await manager.onNotification({ id: "old-card", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-old", itemId: "item", startedAtMs: 1,
    } });

    const restarted = new ApprovalManager({
      store: value,
      ownerOpenId: "ou-owner",
      codex: { respondToApproval: vi.fn() },
      sendCard: vi.fn(async () => undefined),
      updateCard,
      approvalConnectionId: "old-card-startup-repair-next",
      now: () => 24 * 60 * 60 * 1_000 + 111,
    });
    await restarted.reconcileApprovalCards();

    expect(updateCard).not.toHaveBeenCalled();
  });

  it("ends the visible card without calling it expired when Codex resolves the request elsewhere", async () => {
    // Break caught: approving or cancelling in the desktop app leaves the
    // corresponding Feishu card looking live.
    const value = store();
    const updateCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard: vi.fn(async () => ({ messageId: "om-resolved", cardId: "card-resolved" })), updateCard, now: () => 100,
    });
    await manager.onNotification({ id: "resolved-card", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1,
    } });

    await manager.onNotification({ method: "serverRequest/resolved", params: { requestId: "resolved-card" } });

    expect(updateCard).toHaveBeenCalledWith({
      messageId: "om-resolved",
      cardId: "card-resolved",
      card: expect.objectContaining({
        header: expect.objectContaining({ title: { tag: "plain_text", content: "审批已结束" } }),
      }),
    });
  });

  it("repairs a terminal card after an update failure and manager restart", async () => {
    // Break caught: the Codex response completes while message.patch fails,
    // leaving no durable way for the restarted bridge to remove the buttons.
    const value = store();
    const sendCard = vi.fn(async () => ({ messageId: "om-repair", cardId: "card-repair" }));
    const first = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard, updateCard: vi.fn(async () => { throw new Error("temporary patch failure"); }),
      approvalConnectionId: "terminal-repair-first", now: () => 100,
    });
    await first.onNotification({ id: "terminal-repair", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1,
    } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "allow-once")?.value;
    await expect(first.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });

    const updateCard = vi.fn(async () => undefined);
    const restarted = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard: vi.fn(async () => undefined), updateCard,
      approvalConnectionId: "terminal-repair-second", now: () => 101,
    });
    await restarted.reconcileApprovalCards();

    expect(updateCard).toHaveBeenCalledWith({
      messageId: "om-repair",
      cardId: "card-repair",
      card: expect.objectContaining({
        header: expect.objectContaining({ title: { tag: "plain_text", content: "已允许" } }),
      }),
    });
  });

  it("retries a failed terminal card update without replaying the approval", async () => {
    // Break caught: a transient Feishu message.patch failure leaving live
    // buttons until the bridge happens to restart.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100);
      const value = store();
      const respond = vi.fn();
      const updateCard = vi.fn()
        .mockRejectedValueOnce(new Error("temporary patch failure"))
        .mockResolvedValueOnce(undefined);
      const sendCard = vi.fn(async () => ({ messageId: "om-retry", cardId: "card-retry" }));
      const manager = new ApprovalManager({
        store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: respond },
        sendCard, updateCard, now: Date.now,
      });
      await manager.onNotification({ id: "terminal-retry", method: "item/fileChange/requestApproval", params: {
        threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1,
      } });
      const action = sendCard.mock.calls[0]?.[0].card.body.elements
        .flatMap(cardActions)
        .find((button) => button.value.decision === "allow-once")?.value;
      await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });

      await vi.advanceTimersByTimeAsync(60_500);

      expect(updateCard).toHaveBeenCalledTimes(2);
      expect(respond).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("derives safe v2 capabilities from generated-shaped requests without availableDecisions", async () => {
    // Break caught: real generated command approvals hiding the operation the
    // owner must evaluate, or leaking its secret assignment value.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "req-generated", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "secret=abc pnpm test /private/repo", cwd: "/private/repo", reason: "run secret=abc", commandActions: null,
      proposedExecpolicyAmendment: ["pnpm", "test"], proposedNetworkPolicyAmendments: null, environmentId: null, networkApprovalContext: null,
    } });
    const actions = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).map((button) => button.value.decision);
    const serializedCard = JSON.stringify(sendCard.mock.calls[0]?.[0].card);
    expect(actions).toEqual(["allow-once", "always-allow", "deny", "cancel"]);
    expect(serializedCard).toContain("pnpm test /private/repo");
    expect(serializedCard).toContain("secret=[REDACTED]");
    expect(serializedCard).not.toContain("secret=abc");
    expect(serializedCard).toContain("有效至 1970-01-02 08:00");
  });

  it("derives generated file and permissions capability matrices without wire extras", async () => {
    // Break caught: a generated v2 file/permissions request leaving the App Server request unresolved.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "file-generated", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1, reason: null, grantRoot: null } });
    await manager.onNotification({ id: "perm-generated", method: "item/permissions/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-2", environmentId: null, startedAtMs: 1, cwd: "/repo", reason: null, permissions: { network: null, fileSystem: null } } });
    const buttons = (call: number) => sendCard.mock.calls[call]?.[0].card.body.elements.flatMap(cardActions).map((button) => button.value.decision);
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
    const allow = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: allow })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledWith(7, { decision: "approved" });

    await manager.onNotification({ id: "patch", method: "applyPatchApproval", params: {
      conversationId: "thr-1", callId: "call-2", fileChanges: {}, reason: null, grantRoot: null,
    } });
    const cancel = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "cancel")?.value;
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
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).rejects.toThrow("invalid response");
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledTimes(2);
  });

  it.each(["server-resolved", "manager-close"] as const)("does not revive a response after a %s fence wins during its write", async (fence) => {
    // Break caught: a deterministic rejection resetting `resolving` to
    // pending after shutdown/server resolution, making the old card replayable.
    let rejectWrite!: (error: Error) => void;
    const write = new Promise<void>((_resolve, reject) => { rejectWrite = reject; });
    const respondToApprovalAsync = vi.fn(() => write);
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, now: () => 100,
    });
    await manager.onNotification({ id: `write-${fence}`, method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
    } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    const response = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action });
    await vi.waitFor(() => expect(respondToApprovalAsync).toHaveBeenCalledOnce());
    if (fence === "server-resolved") {
      await manager.onNotification({ method: "serverRequest/resolved", params: { requestId: `write-${fence}` } });
    } else {
      manager.close();
    }
    rejectWrite(new Error("deterministic write failure"));

    await expect(response).rejects.toThrow("deterministic write failure");
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
  });

  it.each([
    { fence: "server-resolved", expectedState: "completed" },
    { fence: "manager-close", expectedState: "needs_confirmation" },
  ] as const)("finishes successful response bookkeeping safely when $fence wins during its write", async ({ fence, expectedState }) => {
    // Break caught: skipping the durable completion CAS when server resolution
    // wins a successful response write, or saving an exact rule after close.
    const gate = deferred<void>();
    const respondToApprovalAsync = vi.fn(() => gate.promise);
    const value = store();
    const nextRespond = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard,
      approvalConnectionId: `success-${fence}`, realpath: identityRealpath, now: () => 100,
    });
    const request = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    await manager.onNotification(request(`success-${fence}`));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    const response = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await vi.waitFor(() => expect(respondToApprovalAsync).toHaveBeenCalledOnce());
    if (fence === "server-resolved") {
      await manager.onNotification({ method: "serverRequest/resolved", params: { requestId: `success-${fence}` } });
    } else {
      manager.close();
    }
    gate.resolve();

    await expect(response).resolves.toEqual({ accepted: true });
    const generationRef = approvalGenerationRef(`success-${fence}`);
    expect(value.findApprovalIntent(exact?.requestId as string, generationRef)?.state).toBe(expectedState);
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });

    const next = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: nextRespond }, sendCard,
      approvalConnectionId: `next-${fence}`, realpath: identityRealpath, now: () => 101,
    });
    await next.onNotification(request(`next-${fence}`));
    expect(nextRespond).not.toHaveBeenCalled();
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it.each([
    { terminal: "manager close", peer: false },
    { terminal: "server resolution", peer: false },
    { terminal: "peer manager close", peer: true },
    { terminal: "peer server resolution", peer: true },
  ] as const)("does not create exact authority after $terminal during the final post-response cwd snapshot", async ({ terminal, peer }) => {
    // Break caught: a successful response continuation writing authority after
    // a local or durable terminal fence wins while final realpath is pending.
    const directory = await mkdtemp(path.join(tmpdir(), "codex-feishu-final-exact-fence-"));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, "sync.sqlite");
    const primaryStore = SyncStore.open(databasePath);
    stores.push(primaryStore);
    primaryStore.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: "/repo" });
    primaryStore.saveProjectPolicy({ projectKey: "project-1", accessMode: "workspace-write" });
    const peerStore = peer ? SyncStore.open(databasePath) : primaryStore;
    if (peer) stores.push(peerStore);
    const responses: Array<{ requestId: string | number; response: Record<string, unknown> }> = [];
    const finalRealpath = deferred<string>();
    let finalRealpathStarted = false;
    const realpath = vi.fn((cwd: string) => {
      if (responses.length === 1) {
        finalRealpathStarted = true;
        return finalRealpath.promise;
      }
      return Promise.resolve(cwd);
    });
    const sendCard = vi.fn(async () => undefined);
    const codex = {
      respondToApproval: vi.fn(),
      respondToApprovalAsync: vi.fn(async (requestId: string | number, response: Record<string, unknown>) => {
        responses.push({ requestId, response });
      }),
    };
    const approvalConnectionId = `final-fence-${terminal.replaceAll(" ", "-")}`;
    const manager = new ApprovalManager({
      store: primaryStore, ownerOpenId: "ou-owner", codex, sendCard,
      approvalConnectionId, realpath, now: () => 100,
    });
    const peerManager = peer
      ? new ApprovalManager({ store: peerStore, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard: vi.fn(async () => undefined), approvalConnectionId, realpath: identityRealpath, now: () => 100 })
      : manager;
    await manager.onNotification({ id: "final-fence", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    const callback = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    await vi.waitFor(() => expect(finalRealpathStarted).toBe(true));

    if (terminal.includes("close")) {
      peerManager.close();
    } else {
      await peerManager.onNotification({ method: "serverRequest/resolved", params: { requestId: "final-fence" } });
    }
    finalRealpath.resolve("/repo");
    await expect(callback).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });

    const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: ["pnpm test"],
    });
    const exactProjectRef = `project:${createHash("sha256").update("project-1").digest("hex")}`;
    expect(primaryStore.findApprovalRule(exactProjectRef, fingerprint, "item/commandExecution/requestApproval", "once")).toBeNull();
    expect(responses).toHaveLength(1);
  });

  it("makes an ambiguous response-write failure require confirmation and refuses concurrent replay", async () => {
    // Break caught: a broken transport allowing an unknown approval outcome to be retried or sent twice.
    const value = store();
    const respondToApproval = vi.fn(() => { throw new JsonRpcWriteAmbiguousError("broken pipe"); });
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "ambiguous", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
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
    const firstAction = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    const secondAction = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: firstAction });
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: secondAction });
    expect(respondToApproval).toHaveBeenNthCalledWith(1, 7, { decision: "accept" });
    expect(respondToApproval).toHaveBeenNthCalledWith(2, "7", { decision: "accept" });
  });

  it("keeps live parent and child generation intents exactly isolated when one manager closes", async () => {
    // Break caught: constructor-wide recovery or prefix `g:` matching
    // `g:child`, leaving durable state divergent from a live card response.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const parentRespond = vi.fn();
    const childRespond = vi.fn();
    const request = (id: string) => ({ id, method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
    } });
    const parent = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: parentRespond }, sendCard,
      approvalConnectionId: "g", randomId: () => "shared-nonce", now: () => 100,
    });
    await parent.onNotification(request("parent"));
    const child = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: childRespond }, sendCard,
      approvalConnectionId: "g:child", randomId: () => "shared-nonce", now: () => 100,
    });
    await child.onNotification(request("child"));
    const parentAction = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "allow-once")?.value;
    const childAction = sendCard.mock.calls[1]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "allow-once")?.value;
    const parentRef = approvalGenerationRef("g");
    const childRef = approvalGenerationRef("g:child");
    const parentRequestRef = parentAction?.requestId as string;
    const childRequestRef = childAction?.requestId as string;

    expect(value.findApprovalIntent(parentRequestRef, parentRef)?.state).toBe("pending");
    expect(value.findApprovalIntent(childRequestRef, childRef)?.state).toBe("pending");
    parent.close();
    expect(value.findApprovalIntent(parentRequestRef, parentRef)?.state).toBe("needs_confirmation");
    expect(value.findApprovalIntent(childRequestRef, childRef)?.state).toBe("pending");
    await expect(child.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: childAction })).resolves.toEqual({ accepted: true });
    expect(childRespond).toHaveBeenCalledOnce();
    expect(parentRespond).not.toHaveBeenCalled();
    expect(value.findApprovalIntent(childRequestRef, childRef)?.state).toBe("completed");
  });

  it("lets only one live manager own a request within the same generation", async () => {
    // Break caught: two same-generation managers reading before either insert,
    // then both treating one shared durable row as their authorization claim.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const firstRespond = vi.fn();
    const secondRespond = vi.fn();
    const manager = (respondToApproval: typeof firstRespond) => new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard,
      approvalConnectionId: "same-generation", randomId: () => "same-nonce", now: () => 100,
    });
    const first = manager(firstRespond);
    const second = manager(secondRespond);
    const notification = { id: "shared-request", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
    } };

    await Promise.all([first.onNotification(notification), second.onNotification(notification)]);

    expect(sendCard).toHaveBeenCalledOnce();
    const allow = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "allow-once")?.value;
    await expect(first.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: allow })).resolves.toEqual({ accepted: true });
    await expect(second.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: allow })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(firstRespond).toHaveBeenCalledOnce();
    expect(secondRespond).not.toHaveBeenCalled();
  });

  it("uses an opaque collision-free request identity for delimiter-shaped generations and typed IDs", async () => {
    // Break caught: raw concatenation giving these distinct generation/id
    // tuples the same durable intent key and suppressing the second card.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const first = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, approvalConnectionId: "g", now: () => 100 });
    const second = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, approvalConnectionId: "g:string:child", now: () => 100 });
    await first.onNotification({ id: "child:string:req", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-a", itemId: "item-a", startedAtMs: 1 } });
    await second.onNotification({ id: "req", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-b", itemId: "item-b", startedAtMs: 1 } });

    expect(sendCard).toHaveBeenCalledTimes(2);
    const refs = sendCard.mock.calls.map((call) => call[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "allow-once")?.value.requestId);
    expect(new Set(refs).size).toBe(2);
  });

  it("persists only opaque generation and request references for an approval intent", async () => {
    // Break caught: raw App Server generation or cwd leaking through the
    // idempotency key, generation column, payload, or mobile callback.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const rawGeneration = "private-generation-value";
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard,
      approvalConnectionId: rawGeneration, realpath: identityRealpath, now: () => 100,
    });
    await manager.onNotification({ id: "private-request", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-private", itemId: "item-private", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "allow-once")?.value;
    const generationRef = approvalGenerationRef(rawGeneration);
    const intent = value.findApprovalIntent(action?.requestId as string, generationRef);

    expect(JSON.stringify(intent)).not.toContain(rawGeneration);
    expect(JSON.stringify(intent)).not.toContain("/repo");
    expect(JSON.stringify(sendCard.mock.calls[0]?.[0].card)).not.toContain(rawGeneration);
    expect(JSON.stringify(sendCard.mock.calls[0]?.[0].card)).not.toContain("/repo");
  });

  it("shows a secrets-redacted command while keeping authority inputs out of durable approval artifacts", async () => {
    // Break caught: approval records persisting raw authority inputs, or the
    // visible decision card leaking an assignment secret.
    const directory = await mkdtemp(path.join(tmpdir(), "codex-feishu-exact-privacy-"));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, "sync.sqlite");
    const value = SyncStore.open(databasePath);
    stores.push(value);
    const rawCommand = "SECRET=private-secret-value pnpm test /private/raw-project";
    const rawCwd = "/private/raw-cwd";
    const rawProjectPath = "/private/raw-project";
    const appServerGeneration = "private-app-server-generation";
    const secretValue = "private-secret-value";
    value.bindThreadChat({ threadId: "thr-private", chatId: "oc-private", projectKey: rawProjectPath, cwd: rawCwd });
    value.saveProjectPolicy({ projectKey: rawProjectPath, accessMode: "workspace-write" });
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard,
      approvalConnectionId: appServerGeneration, realpath: identityRealpath, now: () => 100,
    });
    await manager.onNotification({ id: "private-exact", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-private", turnId: "turn-private", itemId: "item-private", startedAtMs: 1,
      command: rawCommand, cwd: rawCwd, proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-private", action: exact });

    const generationRef = approvalGenerationRef(appServerGeneration);
    const intent = value.findApprovalIntent(exact?.requestId as string, generationRef);
    const canonicalCwd = await resolveTrustedCanonicalCwd(rawCwd, identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: rawProjectPath, scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: [rawCommand],
    });
    const rule = value.findApprovalRule(
      `project:${createHash("sha256").update(rawProjectPath).digest("hex")}`,
      fingerprint,
      "item/commandExecution/requestApproval",
      "once",
    );
    const Database = loadCoreDependency("better-sqlite3") as new (
      filename: string,
      options: { readonly: boolean },
    ) => { prepare(sql: string): { all(): unknown[] }; close(): void };
    const database = new Database(databasePath, { readonly: true });
    const commits = database.prepare("SELECT * FROM approval_rule_commits").all();
    const audits = database.prepare("SELECT kind, project_key, details_json FROM audit_events").all();
    database.close();
    const card = JSON.stringify(sendCard.mock.calls[0]?.[0].card);
    const durableArtifacts = JSON.stringify([intent, commits, rule, audits]);

    for (const secret of [rawCommand, rawCwd, rawProjectPath, appServerGeneration, secretValue]) {
      expect(durableArtifacts).not.toContain(secret);
    }
    expect(card).toContain("pnpm test /private/raw-project");
    expect(card).toContain("SECRET=[REDACTED]");
    expect(card).not.toContain(secretValue);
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
      .flatMap(cardActions)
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
      .flatMap(cardActions)
      .find((button) => button.value.decision === "allow-once")?.value;
    expect(JSON.stringify(currentAction)).not.toContain("generation-new");
    const oldGenerationRef = approvalGenerationRef("generation-old");
    const newGenerationRef = approvalGenerationRef("generation-new");
    const staleRequestRef = staleAction?.requestId as string;
    const currentRequestRef = currentAction?.requestId as string;
    expect(value.findApprovalIntent(staleRequestRef, oldGenerationRef)?.state).toBe("pending");

    await expect(second.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: staleAction })).resolves.toEqual({ accepted: false, reason: "mismatch" });
    expect(secondRespond).not.toHaveBeenCalled();
    await expect(second.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: currentAction })).resolves.toEqual({ accepted: true });
    expect(secondRespond).toHaveBeenCalledWith("connection-local-id", { decision: "accept" });
    expect(firstRespond).not.toHaveBeenCalled();
    first.close();
    expect(value.findApprovalIntent(staleRequestRef, oldGenerationRef)?.state).toBe("needs_confirmation");
    expect(value.findApprovalIntent(currentRequestRef, newGenerationRef)?.state).toBe("completed");
  });

  it("marks a response-written bookkeeping remainder needs-confirmation on connection close", async () => {
    // Break caught: a successful App Server response whose durable completion
    // failed remaining pending after the owning connection closes.
    const value = store();
    const complete = vi.spyOn(value, "completeApprovalIntent").mockImplementation(() => { throw new Error("disk full after response"); });
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard,
      approvalConnectionId: "close-repair-generation", now: () => 100,
    });
    await manager.onNotification({ id: "close-repair", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    const requestRef = (action as { requestId: string }).requestId;
    const generationRef = approvalGenerationRef("close-repair-generation");
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    expect(value.findApprovalIntent(requestRef, generationRef)?.state).toBe("pending");
    complete.mockRestore();

    manager.close();

    expect(value.findApprovalIntent(requestRef, generationRef)?.state).toBe("needs_confirmation");
  });

  it("does not persist an exact rule after losing the durable pending transition", async () => {
    // Break caught: a response racing scoped recovery and then saving a
    // permanent rule even though its exact intent CAS no longer owned pending.
    const value = store();
    const firstRespond = vi.fn();
    const nextRespond = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const first = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: firstRespond }, sendCard,
      approvalConnectionId: "cas-owner", realpath: identityRealpath, now: () => 100,
    });
    const request = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    await first.onNotification(request("cas-first"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    value.markPendingApprovalGenerationNeedsConfirmation(approvalGenerationRef("cas-owner"));

    await expect(first.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(firstRespond).not.toHaveBeenCalled();
    const next = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: nextRespond }, sendCard,
      approvalConnectionId: "cas-next", realpath: identityRealpath, now: () => 101,
    });
    await next.onNotification(request("cas-next"));

    expect(nextRespond).not.toHaveBeenCalled();
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it("releases an unsent approval so the repeated desktop snapshot can retry the card", async () => {
    // Break caught: CardKit rejecting a card after the durable reservation,
    // leaving the still-pending desktop approval permanently invisible.
    const value = store();
    const sendCard = vi.fn()
      .mockRejectedValueOnce(new Error("card unavailable"))
      .mockResolvedValueOnce(undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard,
      approvalConnectionId: "close-card-generation", now: () => 100,
    });
    const notification = { id: "close-card", method: "item/fileChange/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1,
    } };
    await expect(manager.onNotification(notification)).rejects.toThrow("card unavailable");
    const generationRef = approvalGenerationRef("close-card-generation");
    expect(value.findPendingApprovalIntents(generationRef)).toEqual([]);

    await expect(manager.onNotification(notification)).resolves.toBeUndefined();
    expect(sendCard).toHaveBeenCalledTimes(2);
    expect(value.findPendingApprovalIntents(generationRef)).toHaveLength(1);
  });

  it("never reopens an approval after a successful async response write when bookkeeping fails", async () => {
    // Break caught: an audit/intent failure causing a second App Server response after bytes were already written.
    const value = store();
    const complete = vi.spyOn(value, "completeApprovalIntent").mockImplementation(() => { throw new Error("disk full after response"); });
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, approvalConnectionId: "bookkeeping-generation", now: () => 100 });
    await manager.onNotification({ id: "bookkeeping", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
    complete.mockRestore();
    new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync: vi.fn(async () => undefined) }, sendCard: vi.fn(async () => undefined), approvalConnectionId: "bookkeeping-restarted", recoverApprovalConnectionId: "bookkeeping-generation", now: () => 101 });
    expect(value.findApprovalIntent((action as { requestId: string }).requestId, approvalGenerationRef("bookkeeping-generation"))?.state).toBe("needs_confirmation");
  });

  it("keeps a successful response terminal when only audit persistence fails", async () => {
    // Break caught: audit outage reauthorizing an already-written JSON-RPC approval on replay.
    const value = store();
    const audit = vi.spyOn(value, "appendAuditEvent").mockImplementation(() => { throw new Error("audit unavailable"); });
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "audit-fail", method: "item/fileChange/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "item", startedAtMs: 1 } });
    const action = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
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
      .flatMap(cardActions)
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
      .flatMap(cardActions)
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
      .flatMap(cardActions)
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
      .flatMap(cardActions)
      .find((button: { value: { decision?: string } }) => button.value.decision === "always-allow")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action })).resolves.toEqual({ accepted: true });
    expect(respondToApproval).toHaveBeenCalledWith("req-rule", {
      decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm", "test"] } },
    });
  });

  it("prepares a protocol amendment card without waiting for local filesystem resolution", async () => {
    // Break caught: capability selection occurring after local exact cwd work,
    // allowing a hanging host resolver to suppress a protocol-native card.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const never = new Promise<string>(() => undefined);
    const realpath = vi.fn(() => never);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard, realpath, now: () => 100,
    });
    const preparing = manager.onNotification({ id: "protocol-no-filesystem", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "secret-value pnpm test /private/project", cwd: "/private/project",
      proposedExecpolicyAmendment: ["pnpm", "test"],
    } });
    await Promise.resolve();

    expect(realpath).not.toHaveBeenCalled();
    await expect(preparing).resolves.toBeUndefined();
    const decisions = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .map((button) => button.value.decision);
    expect(decisions).toContain("always-allow");
  });

  it("falls back to non-persistent approval choices when pre-card realpath reaches its deadline", async () => {
    // Break caught: local exact preparation pinning notification drain forever
    // because a host realpath never settles and has no abort/deadline boundary.
    vi.useFakeTimers();
    try {
      const value = store();
      const sendCard = vi.fn(async () => undefined);
      let signal: AbortSignal | undefined;
      const realpath = vi.fn((_cwd: string, currentSignal?: AbortSignal) => {
        signal = currentSignal;
        return new Promise<string>(() => undefined);
      });
      const manager = new ApprovalManager({
        store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
        sendCard, realpath, realpathDeadlineMs: 100,
      });
      let settled = false;
      const preparing = manager.onNotification({ id: "deadline-before-card", method: "item/commandExecution/requestApproval", params: {
        threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
        command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
      } });
      void preparing.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(100);

      expect(settled).toBe(true);
      await expect(preparing).resolves.toBeUndefined();
      expect(sendCard).toHaveBeenCalledOnce();
      const decisions = sendCard.mock.calls[0]?.[0].card.body.elements
        .flatMap(cardActions)
        .map((button) => button.value.decision);
      expect(decisions).toContain("allow-once");
      expect(decisions).not.toContain("always-allow-exact");
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves and exactly reuses a local always-allow rule without claiming an App Server amendment", async () => {
    // Break caught: a local exact rule widening to another command/path/project or returning amendment-shaped protocol data.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath: identityRealpath, now: () => 100 });
    const notification = (id: string, command = "pnpm test /repo/a.ts", cwd = "/repo") => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command, cwd, proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("exact-1"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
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

  it.each(["response-written", "commit"] as const)("keeps an exact response terminal without authority when %s bookkeeping fails", async (failure) => {
    // Break caught: successful response bytes being replayed or converted into
    // a permanent rule after the post-write commit/audit boundary fails.
    const value = store();
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value,
      ownerOpenId: "ou-owner",
      codex: { respondToApproval: vi.fn(), respondToApprovalAsync },
      sendCard,
      approvalConnectionId: `exact-${failure}-failure`,
      realpath: identityRealpath,
      now: () => 100,
    });
    const failureSpy = failure === "response-written"
      ? vi.spyOn(value, "markExactApprovalResponseWritten").mockImplementation(() => { throw new Error("response bookkeeping unavailable"); })
      : vi.spyOn(value, "commitExactRuleFromApproval").mockImplementation(() => { throw new Error("commit unavailable"); });
    await manager.onNotification({ id: `exact-${failure}`, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;

    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });

    const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: ["pnpm test"],
    });
    const exactProjectRef = `project:${createHash("sha256").update("project-1").digest("hex")}`;
    expect(value.findApprovalRule(exactProjectRef, fingerprint, "item/commandExecution/requestApproval", "once")).toBeNull();
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
    failureSpy.mockRestore();
  });

  it("commits exact authority before a best-effort audit and never replays the successful response", async () => {
    // Break caught: approval_resolved audit running before the Task 1
    // transaction, so an audit outage bypasses the atomic authority decision.
    const value = store();
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const commit = vi.spyOn(value, "commitExactRuleFromApproval");
    const appendAuditEvent = value.appendAuditEvent.bind(value);
    const audit = vi.spyOn(value, "appendAuditEvent").mockImplementation((input) => {
      if (input.kind === "approval_resolved") throw new Error("audit unavailable");
      return appendAuditEvent(input);
    });
    const generation = "exact-audit-after-commit";
    const manager = new ApprovalManager({
      store: value,
      ownerOpenId: "ou-owner",
      codex: { respondToApproval: vi.fn(), respondToApprovalAsync },
      sendCard,
      approvalConnectionId: generation,
      realpath: identityRealpath,
      now: () => 100,
    });
    await manager.onNotification({ id: "exact-audit-after-commit", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;

    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });

    const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: ["pnpm test"],
    });
    const exactProjectRef = `project:${createHash("sha256").update("project-1").digest("hex")}`;
    expect(commit).toHaveBeenCalledOnce();
    expect(commit.mock.invocationCallOrder[0]).toBeLessThan(audit.mock.invocationCallOrder[0] ?? 0);
    expect(value.findApprovalRule(exactProjectRef, fingerprint, "item/commandExecution/requestApproval", "once")).not.toBeNull();
    expect(value.findApprovalIntent(exact?.requestId as string, approvalGenerationRef(generation))?.state).toBe("completed");
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();

    manager.close();
    await manager.onNotification({ method: "serverRequest/resolved", params: { requestId: "exact-audit-after-commit" } });
    expect(value.findApprovalRule(exactProjectRef, fingerprint, "item/commandExecution/requestApproval", "once")).not.toBeNull();
    expect(value.findApprovalIntent(exact?.requestId as string, approvalGenerationRef(generation))?.state).toBe("completed");
    commit.mockRestore();
    audit.mockRestore();
  });

  it("terminalizes a rejected exact commit before best-effort audit without creating authority", async () => {
    // Break caught: audit running before a rejected transaction, or commit
    // rejection leaving the written response replayable or authority present.
    const value = store();
    const order: string[] = [];
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const commit = vi.spyOn(value, "commitExactRuleFromApproval").mockImplementation(() => {
      order.push("commit");
      return { committed: false, reason: "snapshot_changed" };
    });
    const revokeExactApprovalCommit = value.revokeExactApprovalCommit.bind(value);
    const revoke = vi.spyOn(value, "revokeExactApprovalCommit").mockImplementation((...input) => {
      order.push("revoke");
      return revokeExactApprovalCommit(...input);
    });
    const appendAuditEvent = value.appendAuditEvent.bind(value);
    const audit = vi.spyOn(value, "appendAuditEvent").mockImplementation((input) => {
      if (input.kind === "approval_resolved") order.push("audit");
      return appendAuditEvent(input);
    });
    const generation = "exact-rejected-commit";
    const manager = new ApprovalManager({
      store: value,
      ownerOpenId: "ou-owner",
      codex: { respondToApproval: vi.fn(), respondToApprovalAsync },
      sendCard,
      approvalConnectionId: generation,
      realpath: identityRealpath,
      now: () => 100,
    });
    await manager.onNotification({ id: "exact-rejected-commit", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;

    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });

    const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: ["pnpm test"],
    });
    const exactProjectRef = `project:${createHash("sha256").update("project-1").digest("hex")}`;
    expect(order).toEqual(["commit", "revoke", "audit"]);
    expect(value.findApprovalRule(exactProjectRef, fingerprint, "item/commandExecution/requestApproval", "once")).toBeNull();
    expect(value.findApprovalIntent(exact?.requestId as string, approvalGenerationRef(generation))?.state).toBe("needs_confirmation");
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
    commit.mockRestore();
    revoke.mockRestore();
    audit.mockRestore();
  });

  it("does not commit exact authority when the final trusted cwd snapshot changes after response success", async () => {
    // Break caught: the pre-response cwd fingerprint being reused after the
    // filesystem identity changes during the final post-write snapshot.
    const value = store();
    let calls = 0;
    const realpath = vi.fn(async (cwd: string) => {
      calls += 1;
      return calls === 5 ? "/other" : cwd;
    });
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync },
      sendCard, realpath, now: () => 100,
    });
    await manager.onNotification({ id: "final-cwd-mismatch", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;

    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });

    const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: ["pnpm test"],
    });
    expect(value.findApprovalRule(`project:${createHash("sha256").update("project-1").digest("hex")}`, fingerprint)).toBeNull();
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
  });

  it("rechecks an exact rule against the current protocol capabilities before auto-allowing", async () => {
    // Break caught: a prior local rule emitting `accept` when this request's explicit wire capability no longer allows it.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath: identityRealpath, now: () => 100 });
    const first = { id: "exact-capability-1", method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: "one", startedAtMs: 1, command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null } };
    await manager.onNotification(first);
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await manager.onNotification({ ...first, id: "exact-capability-no-accept", params: { ...first.params, itemId: "two", availableDecisions: ["decline", "cancel"] } });
    expect(respondToApproval).toHaveBeenCalledTimes(1);
    const choices = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap(cardActions).map((button) => button.value.decision);
    expect(choices).toEqual(["deny", "cancel"]);
  });

  it("does not reuse an exact rule when only cwd differs for a relative command", async () => {
    // Break caught: a relative path command approved in one cwd being replayed from another project context.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath: identityRealpath, now: () => 100 });
    const notification = (id: string, cwd: string) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command: "pnpm test relative.ts", cwd, proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("cwd-one", "/repo"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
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
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath: identityRealpath, now: () => 100 });

    await manager.onNotification(notification("mapping-cwd-save", "thr-1", "turn-1"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: true });

    await manager.onNotification(notification("mapping-cwd-same", "thr-1", "turn-2"));
    expect(respondToApproval).toHaveBeenCalledTimes(2);
    expect(sendCard).toHaveBeenCalledOnce();

    await manager.onNotification(notification("mapping-cwd-other", "thr-2", "turn-3"));
    expect(respondToApproval).toHaveBeenCalledTimes(2);
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "darwin")("distinguishes macOS cwd spellings that normalize equally but realpath differently", async () => {
    // Break caught: `/tmp/..` being collapsed lexically to `/` even though
    // macOS resolves the `/tmp` symlink first and produces `/private`.
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    const request = (id: string, cwd: string) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: "pnpm test relative.ts", cwd, proposedExecpolicyAmendment: null,
    } });
    expect(path.normalize("/tmp/..")).toBe(path.normalize("/"));
    expect(await filesystemRealpath("/tmp/..")).not.toBe(await filesystemRealpath("/"));

    await manager.onNotification(request("effective-save", "/tmp/.."));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: true });
    await manager.onNotification(request("effective-other", "/"));

    expect(respondToApproval).toHaveBeenCalledOnce();
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it("treats two cwd aliases with the same filesystem realpath as one exact operation", async () => {
    // Break caught: filesystem aliases for the same actual cwd creating
    // different authorization keys despite identical execution semantics.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-cwd-alias-"));
    temporaryDirectories.push(root);
    await mkdir(path.join(root, "target"));
    await symlink(path.join(root, "target"), path.join(root, "alias"), "dir");
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    const request = (id: string, cwd: string) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: "pnpm test relative.ts", cwd, proposedExecpolicyAmendment: null,
    } });

    await manager.onNotification(request("alias-save", path.join(root, "target")));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await manager.onNotification(request("alias-auto", path.join(root, "alias")));

    expect(respondToApproval).toHaveBeenCalledTimes(2);
    expect(sendCard).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "ENOENT", resolve: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); } },
    { label: "EACCES", resolve: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } },
    { label: "symlink loop", resolve: async () => { throw Object.assign(new Error("loop"), { code: "ELOOP" }); } },
    { label: "relative result", resolve: async () => "relative/repo" },
    { label: "foreign result", resolve: async () => process.platform === "win32" ? "/foreign/repo" : "C:\\foreign\\repo" },
  ])("disables local exact when realpath yields $label while retaining protocol amendment", async ({ label, resolve }) => {
    // Break caught: an unresolved or non-host filesystem identity rendering,
    // saving, matching, or auto-applying a plugin-local permanent rule.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard,
      realpath: resolve, now: () => 100,
    });
    const request = (id: string, amendment: unknown) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: `pnpm test ${label}`, cwd: "/repo", proposedExecpolicyAmendment: amendment,
    } });

    await manager.onNotification(request(`local-${label}`, null));
    await manager.onNotification(request(`protocol-${label}`, ["pnpm", "test"]));
    const decisions = (call: number) => sendCard.mock.calls[call]?.[0].card.body.elements
      .flatMap(cardActions)
      .map((button) => button.value.decision);
    expect(decisions(0)).not.toContain("always-allow-exact");
    expect(decisions(1)).toContain("always-allow");
  });

  it("disables host-local exact rules for an explicit non-host execution environment", async () => {
    // Break caught: resolving a container/remote cwd against an accidentally
    // matching directory on the bridge host and treating it as the turn cwd.
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const realpath = vi.fn(identityRealpath);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, realpath, now: () => 100,
    });
    await manager.onNotification({ id: "remote-environment", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", environmentId: "container-1", proposedExecpolicyAmendment: null,
    } });

    const decisions = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .map((button) => button.value.decision);
    expect(decisions).not.toContain("always-allow-exact");
    expect(realpath).not.toHaveBeenCalled();
  });

  it("rechecks filesystem identity immediately before local auto-authorization", async () => {
    // Break caught: a symlink target changing after the initial request
    // snapshot but before the automatic App Server response is written.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-cwd-race-"));
    temporaryDirectories.push(root);
    await mkdir(path.join(root, "first"));
    await mkdir(path.join(root, "second"));
    const firstCanonical = await filesystemRealpath(path.join(root, "first"));
    const secondCanonical = await filesystemRealpath(path.join(root, "second"));
    let racing = false;
    let raceCalls = 0;
    const realpath = vi.fn(async () => {
      if (!racing) return firstCanonical;
      raceCalls += 1;
      return raceCalls === 1 ? firstCanonical : secondCanonical;
    });
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath, now: () => 100 });
    const request = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: "pnpm test relative.ts", cwd: "/virtual/link", proposedExecpolicyAmendment: null,
    } });
    await manager.onNotification(request("race-save"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });

    racing = true;
    await manager.onNotification(request("race-auto"));

    expect(respondToApproval).toHaveBeenCalledOnce();
    expect(sendCard).toHaveBeenCalledTimes(2);
    const decisions = sendCard.mock.calls[1]?.[0].card.body.elements
      .flatMap(cardActions)
      .map((button) => button.value.decision);
    expect(decisions).not.toContain("always-allow-exact");
  });

  it("claims an exact-rule callback before awaiting its filesystem recheck", async () => {
    // Break caught: two button deliveries both passing an async realpath
    // recheck before either one claims resolving and writing two responses.
    const gate = deferred<string>();
    let block = false;
    const realpath = vi.fn((cwd: string) => block ? gate.promise : Promise.resolve(cwd));
    const value = store();
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, realpath, now: () => 100 });
    await manager.onNotification({ id: "exact-concurrent", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;

    block = true;
    const first = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await vi.waitFor(() => expect(realpath.mock.calls.length).toBeGreaterThan(3));
    const replay = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    gate.resolve("/repo");

    await expect(Promise.all([first, replay])).resolves.toEqual([
      { accepted: true },
      { accepted: false, reason: "unresolved" },
    ]);
    expect(respondToApprovalAsync).toHaveBeenCalledOnce();
  });

  it("does not auto-respond after server resolution during the final cwd recheck", async () => {
    // Break caught: a local exact rule re-authorizing a request after
    // serverRequest/resolved won the race with the final pre-send realpath.
    const gate = deferred<string>();
    let callCount = 0;
    let blockCall: number | null = null;
    const realpath = vi.fn(async (cwd: string) => {
      callCount += 1;
      if (callCount === blockCall) return gate.promise;
      return cwd;
    });
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath, now: () => 100 });
    const request = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    await manager.onNotification(request("resolved-auto-rule"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    expect(respondToApproval).toHaveBeenCalledOnce();

    blockCall = callCount + 3;
    const auto = manager.onNotification(request("resolved-auto"));
    await vi.waitFor(() => expect(callCount).toBe(blockCall));
    await manager.onNotification({ method: "serverRequest/resolved", params: { requestId: "resolved-auto" } });
    gate.resolve("/repo");
    await auto;

    expect(respondToApproval).toHaveBeenCalledOnce();
    expect(sendCard).toHaveBeenCalledOnce();
  });

  it("does not auto-respond after expiry during the final cwd recheck", async () => {
    // Break caught: a rule match awaiting realpath beyond its TTL and then
    // writing an automatic acceptance without one final expiry fence.
    const gate = deferred<string>();
    let callCount = 0;
    let blockCall: number | null = null;
    let now = 100;
    const realpath = vi.fn(async (cwd: string) => {
      callCount += 1;
      if (callCount === blockCall) return gate.promise;
      return cwd;
    });
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath, now: () => now, approvalTtlMs: 60_000 });
    const request = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: `turn-${id}`, itemId: id, startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    await manager.onNotification(request("expired-auto-rule"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    expect(respondToApproval).toHaveBeenCalledOnce();

    blockCall = callCount + 3;
    const auto = manager.onNotification(request("expired-auto"));
    await vi.waitFor(() => expect(callCount).toBe(blockCall));
    now = 60_101;
    gate.resolve("/repo");
    await auto;

    expect(respondToApproval).toHaveBeenCalledOnce();
    expect(sendCard).toHaveBeenCalledOnce();
  });

  it("does not send an approval card after the final pre-card cwd fence expires", async () => {
    // Break caught: expiry during the last filesystem await producing a card
    // that is already terminal and can never authorize its displayed action.
    const gate = deferred<string>();
    let callCount = 0;
    let now = 100;
    const realpath = vi.fn((cwd: string) => {
      callCount += 1;
      return callCount === 3 ? gate.promise : Promise.resolve(cwd);
    });
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard, realpath, now: () => now, approvalTtlMs: 60_000,
    });
    const preparing = manager.onNotification({ id: "expired-before-card", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    await vi.waitFor(() => expect(callCount).toBe(3));
    now = 60_100;
    gate.resolve("/repo");
    await preparing;

    expect(sendCard).not.toHaveBeenCalled();
  });

  it("keeps a written exact response terminal without authority when its final cwd fence expires", async () => {
    // Break caught: expiry during post-response canonicalization still
    // committing authority or reopening the already-written response.
    const gate = deferred<string>();
    let calls = 0;
    let now = 100;
    const responses: Array<{ requestId: string | number; response: Record<string, unknown> }> = [];
    const realpath = vi.fn((cwd: string) => {
      calls += 1;
      return calls === 5 ? gate.promise : Promise.resolve(cwd);
    });
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value,
      ownerOpenId: "ou-owner",
      codex: {
        respondToApproval: vi.fn(),
        respondToApprovalAsync: vi.fn(async (requestId: string | number, response: Record<string, unknown>) => {
          responses.push({ requestId, response });
        }),
      },
      sendCard,
      realpath,
      now: () => now,
      approvalTtlMs: 60_000,
    });
    await manager.onNotification({ id: "expired-final-cwd", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    const callback = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await vi.waitFor(() => expect(calls).toBe(5));
    now = 60_100;
    gate.resolve("/repo");

    await expect(callback).resolves.toEqual({ accepted: true });
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });
    const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: ["pnpm test"],
    });
    expect(value.findApprovalRule(`project:${createHash("sha256").update("project-1").digest("hex")}`, fingerprint)).toBeNull();
    expect(responses).toHaveLength(1);
  });

  it("settles a post-response hanging final realpath at its deadline without rule or replay", async () => {
    // Break caught: a successful response remaining forever in response_written
    // because the final canonical snapshot never settles.
    vi.useFakeTimers();
    try {
      const value = store();
      const responses: Array<Record<string, unknown>> = [];
      const sendCard = vi.fn(async () => undefined);
      let calls = 0;
      let finalSignal: AbortSignal | undefined;
      const realpath = vi.fn((cwd: string, signal?: AbortSignal) => {
        calls += 1;
        if (calls === 5) {
          finalSignal = signal;
          return new Promise<string>(() => undefined);
        }
        return Promise.resolve(cwd);
      });
      const manager = new ApprovalManager({
        store: value,
        ownerOpenId: "ou-owner",
        codex: {
          respondToApproval: vi.fn(),
          respondToApprovalAsync: vi.fn(async (_requestId: string | number, response: Record<string, unknown>) => {
            responses.push(response);
          }),
        },
        sendCard,
        realpath,
        realpathDeadlineMs: 100,
      });
      await manager.onNotification({ id: "deadline-final-cwd", method: "item/commandExecution/requestApproval", params: {
        threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
        command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
      } });
      const exact = sendCard.mock.calls[0]?.[0].card.body.elements
        .flatMap(cardActions)
        .find((button) => button.value.decision === "always-allow-exact")?.value;
      let settled = false;
      const callback = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
      void callback.then(() => { settled = true; });
      await vi.waitFor(() => expect(responses).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(100);

      expect(settled).toBe(true);
      await expect(callback).resolves.toEqual({ accepted: true });
      await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });
      const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
      if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
      const fingerprint = normalizedOperationFingerprint({
        projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
        cwd: canonicalCwd, command: ["pnpm test"],
      });
      expect(value.findApprovalRule(`project:${createHash("sha256").update("project-1").digest("hex")}`, fingerprint)).toBeNull();
      expect(responses).toHaveLength(1);
      expect(finalSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reserves a request before awaiting filesystem canonicalization", async () => {
    // Break caught: two copies of one notification both crossing the async
    // realpath boundary and sending duplicate cards or automatic responses.
    const gate = deferred<string>();
    const realpath = vi.fn(() => gate.promise);
    const value = store();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() }, sendCard, realpath, now: () => 100 });
    const notification = { id: "canonicalizing-duplicate", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } };

    const first = manager.onNotification(notification);
    const duplicate = manager.onNotification(notification);
    await vi.waitFor(() => expect(realpath).toHaveBeenCalled());
    expect(realpath).toHaveBeenCalledOnce();
    gate.resolve("/repo");
    await Promise.all([first, duplicate]);

    expect(sendCard).toHaveBeenCalledOnce();
  });

  it("does not revive a server request resolved during filesystem canonicalization", async () => {
    // Break caught: serverRequest/resolved arriving while realpath is pending,
    // then the original handler later emitting a stale authorization card.
    const gate = deferred<string>();
    const realpath = vi.fn(() => gate.promise);
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath, now: () => 100 });
    const preparing = manager.onNotification({ id: "canonicalizing-resolved", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    await vi.waitFor(() => expect(realpath).toHaveBeenCalledOnce());

    await manager.onNotification({ method: "serverRequest/resolved", params: { requestId: "canonicalizing-resolved" } });
    gate.resolve("/repo");
    await preparing;

    expect(sendCard).not.toHaveBeenCalled();
    expect(respondToApproval).not.toHaveBeenCalled();
  });

  it("drops a request when its active mapping changes during initial canonicalization", async () => {
    // Break caught: carrying a canonical result from the pre-await mapping
    // snapshot into a card after that turn context has already moved.
    const gate = deferred<string>();
    const realpath = vi.fn(() => gate.promise);
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath, now: () => 100,
    });
    const preparing = manager.onNotification({ id: "canonicalizing-rebind", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    await vi.waitFor(() => expect(realpath).toHaveBeenCalledOnce());

    value.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: "/other" });
    gate.resolve("/repo");
    await preparing;

    expect(sendCard).not.toHaveBeenCalled();
    expect(respondToApproval).not.toHaveBeenCalled();
  });

  it("refuses to save a mapped-cwd exact rule after the active mapping changes", async () => {
    // Break caught: a card prepared from one mapping cwd saving a rule after
    // the mapped turn context has moved to a different effective directory.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-mapping-cwd-fence-"));
    temporaryDirectories.push(root);
    await mkdir(path.join(root, "first"));
    await mkdir(path.join(root, "second"));
    const value = store();
    value.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: path.join(root, "first") });
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, now: () => 100 });
    await manager.onNotification({ id: "mapping-fence", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test relative.ts", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    value.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: path.join(root, "second") });

    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unsupported" });
    expect(respondToApproval).not.toHaveBeenCalled();
  });

  it("refuses local exact authorization when the mapping changes during its realpath fence", async () => {
    // Break caught: snapshotting the mapping only before async realpath lets a
    // rebind during that await authorize against the stale turn cwd.
    const gate = deferred<string>();
    let blockNext = false;
    const realpath = vi.fn((cwd: string) => {
      if (blockNext) {
        blockNext = false;
        return gate.promise;
      }
      return Promise.resolve(cwd);
    });
    const value = store();
    const respondToApproval = vi.fn();
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: value, ownerOpenId: "ou-owner", codex: { respondToApproval }, sendCard, realpath, now: () => 100,
    });
    await manager.onNotification({ id: "mapping-race", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test relative.ts", proposedExecpolicyAmendment: null,
    } });
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;

    blockNext = true;
    const callback = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await vi.waitFor(() => expect(blockNext).toBe(false));
    value.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: "/other" });
    gate.resolve("/repo");

    await expect(callback).resolves.toEqual({ accepted: false, reason: "unsupported" });
    expect(respondToApproval).not.toHaveBeenCalled();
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
      .flatMap(cardActions);
    expect(firstButtons.map((button) => button.value.decision)).not.toContain("always-allow-exact");
    const forgedExact = { ...firstButtons.find((button) => button.value.decision === "allow-once")?.value, decision: "always-allow-exact" };
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-no-cwd", action: forgedExact })).resolves.toEqual({ accepted: false, reason: "unsupported" });
    expect(respondToApproval).not.toHaveBeenCalled();

    await manager.onNotification(request("unknown-two"));
    expect(sendCard).toHaveBeenCalledTimes(2);
    expect(respondToApproval).not.toHaveBeenCalled();

    await manager.onNotification(request("protocol-rule", ["pnpm", "test"]));
    const protocolAction = sendCard.mock.calls[2]?.[0].card.body.elements
      .flatMap(cardActions)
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
      .flatMap(cardActions)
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
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, realpath: identityRealpath, now: () => 100 });
    const notification = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("auto-rule-one"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await manager.onNotification(notification("auto-rule-two"));
    expect(sendCard).toHaveBeenCalledTimes(2);
    const allowOnce = sendCard.mock.calls[1]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "allow-once")?.value;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: allowOnce })).resolves.toEqual({ accepted: true });
    expect(respondToApprovalAsync).toHaveBeenCalledTimes(3);
  });

  it("does not re-authorize an auto exact rule after response success but bookkeeping failure", async () => {
    // Break caught: an auto-approved response being sent again when post-write completion needs repair or after restart.
    const value = store();
    const respondToApprovalAsync = vi.fn(async () => undefined);
    const sendCard = vi.fn(async () => undefined);
    const manager = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, approvalConnectionId: "repair-generation", realpath: identityRealpath, now: () => 100 });
    const notification = (id: string) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr-1", turnId: "turn-1", itemId: id, startedAtMs: 1, command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null } });
    await manager.onNotification(notification("repair-rule"));
    const exact = sendCard.mock.calls[0]?.[0].card.body.elements.flatMap(cardActions).find((button: { value: { decision?: string } }) => button.value.decision === "always-allow-exact")?.value;
    await manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    const complete = vi.spyOn(value, "completeApprovalIntent").mockImplementation(() => { throw new Error("disk full after write"); });
    const auto = notification("repair-auto");
    await manager.onNotification(auto);
    await manager.onNotification(auto);
    expect(respondToApprovalAsync).toHaveBeenCalledTimes(2);
    const repairGenerationRef = approvalGenerationRef("repair-generation");
    const [repairIntent] = value.findPendingApprovalIntents(repairGenerationRef);
    complete.mockRestore();
    const restarted = new ApprovalManager({ store: value, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn(), respondToApprovalAsync }, sendCard, approvalConnectionId: "repair-generation", recoverApprovalConnectionId: "repair-generation", realpath: identityRealpath, now: () => 101 });
    await restarted.onNotification(auto);
    expect(respondToApprovalAsync).toHaveBeenCalledTimes(2);
    expect(value.findApprovalIntent(repairIntent?.idempotencyKey ?? "", repairGenerationRef)?.state).toBe("needs_confirmation");
  });

  it.each([
    { recovery: "disconnected-exact-generation", expectRule: false },
    { recovery: "unrelated-exact-generation", expectRule: true },
  ] as const)("revokes only the explicitly disconnected response-written generation during recovery: $recovery", async ({ recovery, expectRule }) => {
    // Break caught: restart replaying a response-written exact commit, or a
    // wrong recovery token revoking authority owned by another generation.
    const directory = await mkdtemp(path.join(tmpdir(), "codex-feishu-response-written-recovery-"));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, "sync.sqlite");
    const primaryStore = SyncStore.open(databasePath);
    stores.push(primaryStore);
    primaryStore.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1", cwd: "/repo" });
    primaryStore.saveProjectPolicy({ projectKey: "project-1", accessMode: "workspace-write" });
    const restartStore = SyncStore.open(databasePath);
    stores.push(restartStore);
    const finalCwd = deferred<string>();
    let calls = 0;
    const responses: Array<Record<string, unknown>> = [];
    const cardSender = vi.fn(async () => undefined);
    const manager = new ApprovalManager({
      store: primaryStore,
      ownerOpenId: "ou-owner",
      codex: {
        respondToApproval: vi.fn(),
        respondToApprovalAsync: vi.fn(async (_requestId: string | number, response: Record<string, unknown>) => {
          responses.push(response);
        }),
      },
      sendCard: cardSender,
      approvalConnectionId: "disconnected-exact-generation",
      realpath: vi.fn((cwd: string) => {
        calls += 1;
        return calls === 5 ? finalCwd.promise : Promise.resolve(cwd);
      }),
      now: () => 100,
    });
    await manager.onNotification({ id: "response-written-recovery", method: "item/commandExecution/requestApproval", params: {
      threadId: "thr-1", turnId: "turn-1", itemId: "item-1", startedAtMs: 1,
      command: "pnpm test", cwd: "/repo", proposedExecpolicyAmendment: null,
    } });
    const exact = cardSender.mock.calls[0]?.[0].card.body.elements
      .flatMap(cardActions)
      .find((button) => button.value.decision === "always-allow-exact")?.value;
    const callback = manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact });
    await vi.waitFor(() => expect(responses).toHaveLength(1));

    new ApprovalManager({
      store: restartStore, ownerOpenId: "ou-owner", codex: { respondToApproval: vi.fn() },
      sendCard: vi.fn(async () => undefined), approvalConnectionId: "new-generation",
      recoverApprovalConnectionId: recovery, realpath: identityRealpath, now: () => 101,
    });
    finalCwd.resolve("/repo");
    await callback;
    await expect(manager.onCardAction({ operatorOpenId: "ou-owner", chatId: "oc-1", action: exact })).resolves.toEqual({ accepted: false, reason: "unresolved" });

    const canonicalCwd = await resolveTrustedCanonicalCwd("/repo", identityRealpath);
    if (canonicalCwd === null) throw new Error("test setup did not resolve canonical cwd");
    const fingerprint = normalizedOperationFingerprint({
      projectKey: "project-1", scope: "project", method: "item/commandExecution/requestApproval",
      cwd: canonicalCwd, command: ["pnpm test"],
    });
    expect(primaryStore.findApprovalRule(`project:${createHash("sha256").update("project-1").digest("hex")}`, fingerprint) !== null).toBe(expectRule);
    expect(primaryStore.findApprovalIntent(exact?.requestId as string, approvalGenerationRef("disconnected-exact-generation"))?.state)
      .toBe(expectRule ? "completed" : "needs_confirmation");
    expect(responses).toHaveLength(1);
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
