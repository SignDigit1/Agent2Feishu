import { randomUUID } from "node:crypto";

import type { AccessMode } from "@codex-feishu/core/contracts";
import type { SyncStore } from "@codex-feishu/core/store";
import {
  renderApprovalCard,
  renderProjectModeConfirmationCard,
  renderProjectModeCard,
  type ApprovalCard,
  type ApprovalCardButton,
  type ApprovalCardKind,
} from "@codex-feishu/feishu/cards/approval-card";

export type TurnPolicy = {
  approvalPolicy: "untrusted" | "on-request";
  sandboxPolicy:
    | { type: "readOnly"; networkAccess: false }
    | { type: "workspaceWrite"; writableRoots: string[]; networkAccess: false; excludeTmpdirEnvVar: false; excludeSlashTmp: false }
    | { type: "dangerFullAccess" };
};

/** The sole persisted-project-mode to App Server policy mapping. */
export function toTurnPolicy(accessMode: AccessMode, cwd: string): TurnPolicy {
  switch (accessMode) {
    case "read-only":
      return { approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly", networkAccess: false } };
    case "workspace-write":
      return {
        approvalPolicy: "on-request",
        sandboxPolicy: {
          type: "workspaceWrite", writableRoots: [cwd], networkAccess: false,
          excludeTmpdirEnvVar: false, excludeSlashTmp: false,
        },
      };
    case "full-access":
      return { approvalPolicy: "on-request", sandboxPolicy: { type: "dangerFullAccess" } };
  }
}

export function requireSecondConfirmation(current: AccessMode, target: AccessMode): boolean {
  return current !== "full-access" && target === "full-access";
}

type ApprovalStore = Pick<SyncStore, "findThreadChatMapping" | "findProjectPolicy" | "saveProjectPolicy" | "appendAuditEvent">;
type RequestId = string | number;
type ApprovalResponse = Record<string, unknown>;

export interface ApprovalCodexFacade {
  respondToApproval(requestId: RequestId, response: ApprovalResponse): void;
}

export interface ApprovalCardSender {
  sendApprovalCard(input: { chatId: string; card: ApprovalCard; idempotencyKey: string }): Promise<void>;
}

export interface ApprovalManagerOptions {
  store: ApprovalStore;
  ownerOpenId: string;
  codex: ApprovalCodexFacade;
  sendCard: ApprovalCardSender["sendApprovalCard"];
  now?: () => number;
  randomId?: () => string;
  approvalTtlMs?: number;
}

export type ApprovalActionResult = { accepted: true } | { accepted: false; reason: "malformed" | "not_owner" | "unmapped_chat" | "mismatch" | "expired" | "unresolved" | "unsupported" };

interface PendingApproval {
  requestId: RequestId;
  requestIdKey: string;
  nonce: string;
  ownerOpenId: string;
  chatId: string;
  projectKey: string;
  threadId: string;
  turnId: string;
  kind: ApprovalCardKind;
  method: string;
  availableDecisions: string[];
  proposedExecpolicyAmendment: unknown;
  requestedPermissions: Record<string, unknown> | null;
  expiresAt: number;
  state: "pending" | "resolving" | "resolved" | "expired";
}

interface PendingChallenge {
  challengeId: string;
  nonce: string;
  ownerOpenId: string;
  chatId: string;
  projectKey: string;
  threadId: string;
  targetMode: "full-access";
  expiresAt: number;
  state: "pending" | "resolved" | "expired";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requestIdKey(value: RequestId): string {
  return `${typeof value}:${value}`;
}

function kindForMethod(method: string): ApprovalCardKind | null {
  if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") return "command";
  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") return "file";
  if (method === "item/permissions/requestApproval") return "permissions";
  return null;
}

function availableDecisions(params: Record<string, unknown>): string[] {
  const candidate = params.availableDecisions;
  return Array.isArray(candidate) && candidate.every((entry) => typeof entry === "string")
    ? [...new Set(candidate)] as string[]
    : [];
}

function summaryFor(kind: ApprovalCardKind, params: Record<string, unknown>): string {
  const reason = nonEmptyString(params.reason);
  if (kind === "command") return reason ?? "Codex 请求执行命令。";
  if (kind === "file") return reason ?? "Codex 请求修改文件。";
  return reason ?? "Codex 请求额外权限。";
}

function responseFor(pending: PendingApproval, decision: ApprovalCardButton): ApprovalResponse | null {
  if (decision === "allow-once" && pending.availableDecisions.includes("accept")) {
    return pending.kind === "permissions"
      ? { permissions: pending.requestedPermissions ?? {}, scope: "turn" }
      : { decision: "accept" };
  }
  if (decision === "allow-session" && pending.availableDecisions.includes("acceptForSession")) {
    return pending.kind === "permissions"
      ? { permissions: pending.requestedPermissions ?? {}, scope: "session" }
      : { decision: "acceptForSession" };
  }
  if (
    decision === "always-allow" && pending.kind === "command" &&
    pending.proposedExecpolicyAmendment != null && pending.availableDecisions.includes("acceptWithExecpolicyAmendment")
  ) {
    return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: pending.proposedExecpolicyAmendment } } };
  }
  if (decision === "deny" && pending.kind !== "permissions" && pending.availableDecisions.includes("decline")) return { decision: "decline" };
  if (decision === "cancel" && pending.kind !== "permissions" && pending.availableDecisions.includes("cancel")) return { decision: "cancel" };
  return null;
}

/** Candidate grants may narrow a requested profile but can never introduce a key/value outside it. */
function requestedPermissionSubset(candidate: unknown, requested: unknown): boolean {
  if (candidate === null || typeof candidate !== "object") return candidate === requested;
  if (requested === null || typeof requested !== "object") return false;
  if (Array.isArray(candidate)) {
    if (!Array.isArray(requested)) return false;
    return candidate.every((entry) => requested.some((allowed) => JSON.stringify(allowed) === JSON.stringify(entry)));
  }
  if (Array.isArray(requested)) return false;
  if (!isRecord(candidate) || !isRecord(requested)) return false;
  return Object.entries(candidate).every(([key, value]) => key in requested && requestedPermissionSubset(value, requested[key]));
}

/**
 * Holds only short-lived callback state. Restart therefore turns every
 * unresolved request into a safe no-op instead of reconstructing an allow.
 */
export class ApprovalManager {
  readonly #store: ApprovalStore;
  readonly #ownerOpenId: string;
  readonly #codex: ApprovalCodexFacade;
  readonly #sendCard: ApprovalCardSender["sendApprovalCard"];
  readonly #now: () => number;
  readonly #randomId: () => string;
  readonly #approvalTtlMs: number;
  readonly #pending = new Map<string, PendingApproval>();
  readonly #challenges = new Map<string, PendingChallenge>();

  constructor(options: ApprovalManagerOptions) {
    this.#store = options.store;
    this.#ownerOpenId = options.ownerOpenId;
    this.#codex = options.codex;
    this.#sendCard = options.sendCard;
    this.#now = options.now ?? Date.now;
    this.#randomId = options.randomId ?? randomUUID;
    this.#approvalTtlMs = options.approvalTtlMs ?? 60_000;
  }

  async onNotification(notification: unknown): Promise<void> {
    if (!isRecord(notification) || typeof notification.method !== "string" || !isRecord(notification.params)) return;
    if (notification.method === "serverRequest/resolved") {
      const rawRequestId = notification.params.requestId;
      if (typeof rawRequestId === "string" || typeof rawRequestId === "number") {
        const pending = this.#pending.get(requestIdKey(rawRequestId));
        if (pending?.state === "pending") pending.state = "resolved";
      }
      return;
    }
    if (typeof notification.id !== "string" && typeof notification.id !== "number") return;
    const kind = kindForMethod(notification.method);
    if (kind === null) return;
    const params = notification.params;
    const threadId = nonEmptyString(params.threadId) ?? nonEmptyString(params.conversationId);
    const turnId = nonEmptyString(params.turnId);
    if (threadId === null || turnId === null) return;
    const bound = this.#mappingForThread(threadId);
    if (bound === null) return;
    const key = requestIdKey(notification.id);
    if (this.#pending.has(key)) return;
    const expiresAt = this.#now() + this.#approvalTtlMs;
    const pending: PendingApproval = {
      requestId: notification.id, requestIdKey: key, nonce: this.#randomId(), ownerOpenId: this.#ownerOpenId,
      chatId: bound.chatId, projectKey: bound.projectKey, threadId, turnId, kind, method: notification.method,
      availableDecisions: availableDecisions(params), proposedExecpolicyAmendment: params.proposedExecpolicyAmendment ?? null,
      requestedPermissions: kind === "permissions" && isRecord(params.permissions) ? params.permissions : null,
      expiresAt, state: "pending",
    };
    this.#pending.set(key, pending);
    try {
      await this.#sendCard({
        chatId: pending.chatId,
        idempotencyKey: `approval:${key}:${pending.nonce}`,
        card: renderApprovalCard({ requestId: String(notification.id), nonce: pending.nonce, threadId, turnId, kind,
          availableDecisions: pending.availableDecisions, proposedExecpolicyAmendment: pending.proposedExecpolicyAmendment,
          expiresAt, summary: summaryFor(kind, params) }),
      });
    } catch (error) {
      this.#pending.delete(key);
      throw error;
    }
  }

  async onCardAction(input: { operatorOpenId: string; chatId: string; action: unknown }): Promise<ApprovalActionResult> {
    if (!isRecord(input.action)) return { accepted: false, reason: "malformed" };
    if (input.action.action === "project-mode-confirm") return this.#confirmProjectMode(input, input.action);
    if (input.action.action === "project-mode-request") {
      const threadId = nonEmptyString(input.action.threadId);
      const targetMode = input.action.targetMode;
      if (threadId === null || (targetMode !== "read-only" && targetMode !== "workspace-write" && targetMode !== "full-access")) return { accepted: false, reason: "malformed" };
      const result = await this.requestProjectModeChange({ operatorOpenId: input.operatorOpenId, chatId: input.chatId, threadId, targetMode });
      return result.accepted ? { accepted: true } : { accepted: false, reason: "unmapped_chat" };
    }
    if (input.action.action !== "approval") return { accepted: false, reason: "malformed" };
    const requestId = typeof input.action.requestId === "string" ? input.action.requestId : null;
    const nonce = nonEmptyString(input.action.nonce);
    const threadId = nonEmptyString(input.action.threadId);
    const turnId = nonEmptyString(input.action.turnId);
    const decision = input.action.decision;
    if (requestId === null || nonce === null || threadId === null || turnId === null || !isApprovalButton(decision)) return { accepted: false, reason: "malformed" };
    const pending = [...this.#pending.values()].find((entry) => String(entry.requestId) === requestId);
    if (pending === undefined || pending.nonce !== nonce || pending.threadId !== threadId || pending.turnId !== turnId) return { accepted: false, reason: "mismatch" };
    if (input.operatorOpenId !== pending.ownerOpenId) return { accepted: false, reason: "not_owner" };
    if (input.chatId !== pending.chatId || this.#mappingForThread(threadId)?.chatId !== input.chatId) return { accepted: false, reason: "unmapped_chat" };
    if (pending.state !== "pending") return { accepted: false, reason: "unresolved" };
    if (this.#now() >= pending.expiresAt) {
      pending.state = "expired";
      this.#store.appendAuditEvent({ kind: "approval_expired", projectKey: pending.projectKey, threadId, chatId: input.chatId, details: { requestId: pending.requestIdKey } });
      return { accepted: false, reason: "expired" };
    }
    if (pending.kind === "permissions" && input.action.permissions !== undefined && !requestedPermissionSubset(input.action.permissions, pending.requestedPermissions)) {
      return { accepted: false, reason: "unsupported" };
    }
    const response = responseFor(pending, decision);
    if (response === null) return { accepted: false, reason: "unsupported" };
    // The state transition occurs before responding; JavaScript callbacks in
    // the same process cannot race this one into a second response.
    pending.state = "resolving";
    this.#codex.respondToApproval(pending.requestId, response);
    pending.state = "resolved";
    this.#store.appendAuditEvent({ kind: "approval_resolved", projectKey: pending.projectKey, threadId, chatId: input.chatId, details: { requestId: pending.requestIdKey, decision } });
    return { accepted: true };
  }

  async requestProjectModeChange(input: { operatorOpenId: string; chatId: string; threadId: string; targetMode: AccessMode }): Promise<{ accepted: boolean; needsConfirmation: boolean; challengeId?: string }> {
    const mapping = this.#mappingForThread(input.threadId);
    if (input.operatorOpenId !== this.#ownerOpenId || mapping === null || mapping.chatId !== input.chatId) return { accepted: false, needsConfirmation: false };
    const current = this.#store.findProjectPolicy(mapping.projectKey);
    if (current === null) return { accepted: false, needsConfirmation: false };
    if (!requireSecondConfirmation(current.accessMode, input.targetMode)) {
      this.#store.saveProjectPolicy({ projectKey: mapping.projectKey, accessMode: input.targetMode, updatedAt: this.#now() });
      this.#store.appendAuditEvent({ kind: "project_mode_changed", projectKey: mapping.projectKey, threadId: input.threadId, chatId: input.chatId, details: { targetMode: input.targetMode } });
      return { accepted: true, needsConfirmation: false };
    }
    const challenge: PendingChallenge = { challengeId: this.#randomId(), nonce: this.#randomId(), ownerOpenId: this.#ownerOpenId, chatId: input.chatId, projectKey: mapping.projectKey, threadId: input.threadId, targetMode: "full-access", expiresAt: this.#now() + 60_000, state: "pending" };
    this.#challenges.set(challenge.challengeId, challenge);
    await this.#sendCard({ chatId: input.chatId, idempotencyKey: `project-mode:${challenge.challengeId}`, card: renderProjectModeConfirmationCard(challenge) });
    return { accepted: true, needsConfirmation: true, challengeId: challenge.challengeId };
  }

  close(): void {
    for (const pending of this.#pending.values()) {
      if (pending.state === "pending") {
        pending.state = "expired";
        this.#store.appendAuditEvent({ kind: "approval_needs_confirmation", projectKey: pending.projectKey, threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey } });
      }
    }
    for (const challenge of this.#challenges.values()) if (challenge.state === "pending") challenge.state = "expired";
  }

  /** Sends the mobile project-mode picker for a currently active mapped thread. */
  async sendProjectModeCard(input: { operatorOpenId: string; chatId: string; threadId: string }): Promise<ApprovalActionResult> {
    const mapping = this.#mappingForThread(input.threadId);
    if (input.operatorOpenId !== this.#ownerOpenId) return { accepted: false, reason: "not_owner" };
    if (mapping === null || mapping.chatId !== input.chatId) return { accepted: false, reason: "unmapped_chat" };
    const policy = this.#store.findProjectPolicy(mapping.projectKey);
    if (policy === null) return { accepted: false, reason: "unmapped_chat" };
    await this.#sendCard({ chatId: input.chatId, idempotencyKey: `project-mode-picker:${input.threadId}`, card: renderProjectModeCard({ threadId: input.threadId, projectKey: mapping.projectKey, currentMode: policy.accessMode }) });
    return { accepted: true };
  }

  #mappingForThread(threadId: string): { chatId: string; projectKey: string } | null {
    const mapping = this.#store.findThreadChatMapping(threadId);
    return mapping?.state === "active" ? { chatId: mapping.chatId, projectKey: mapping.projectKey } : null;
  }

  async #confirmProjectMode(input: { operatorOpenId: string; chatId: string }, action: Record<string, unknown>): Promise<ApprovalActionResult> {
    const challengeId = nonEmptyString(action.challengeId);
    const nonce = nonEmptyString(action.nonce);
    const threadId = nonEmptyString(action.threadId);
    const projectKey = nonEmptyString(action.projectKey);
    if (challengeId === null || nonce === null || threadId === null || projectKey === null || action.targetMode !== "full-access") return { accepted: false, reason: "malformed" };
    const challenge = this.#challenges.get(challengeId);
    if (challenge === undefined || challenge.nonce !== nonce || challenge.threadId !== threadId || challenge.projectKey !== projectKey || challenge.targetMode !== "full-access") return { accepted: false, reason: "mismatch" };
    if (input.operatorOpenId !== challenge.ownerOpenId) return { accepted: false, reason: "not_owner" };
    if (input.chatId !== challenge.chatId || this.#mappingForThread(threadId)?.chatId !== input.chatId) return { accepted: false, reason: "unmapped_chat" };
    if (challenge.state !== "pending") return { accepted: false, reason: "unresolved" };
    if (this.#now() >= challenge.expiresAt) {
      challenge.state = "expired";
      return { accepted: false, reason: "expired" };
    }
    challenge.state = "resolved";
    this.#store.saveProjectPolicy({ projectKey, accessMode: "full-access", updatedAt: this.#now() });
    this.#store.appendAuditEvent({ kind: "project_mode_changed", projectKey, threadId, chatId: input.chatId, details: { targetMode: "full-access", challengeId } });
    return { accepted: true };
  }
}

function isApprovalButton(value: unknown): value is ApprovalCardButton {
  return value === "allow-once" || value === "allow-session" || value === "always-allow" || value === "deny" || value === "cancel";
}
