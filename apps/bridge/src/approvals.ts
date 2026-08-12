import { createHash, randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";

import { JsonRpcWriteAmbiguousError } from "@codex-feishu/codex/json-rpc-client";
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

type ApprovalStore = Pick<SyncStore, "findThreadChatMapping" | "findProjectPolicy" | "saveProjectPolicy" | "appendAuditEvent" | "recordOutboundIntent" | "findOutboundIntent" | "completeOutboundIntent" | "findPendingOutboundIntents" | "markOutboundIntentNeedsConfirmation" | "createLatestProjectModeChallenge" | "consumeLatestChallengeAndCompareSetPolicy" | "revokeLatestProjectModeChallenge" | "saveApprovalRule" | "findApprovalRule">;
type RequestId = string | number;
type ApprovalResponse = Record<string, unknown>;

export interface ApprovalCodexFacade {
  respondToApproval(requestId: RequestId, response: ApprovalResponse): void;
  respondToApprovalAsync?(requestId: RequestId, response: ApprovalResponse): Promise<void>;
}

export interface ApprovalCardSender {
  sendApprovalCard(input: { chatId: string; card: ApprovalCard; idempotencyKey: string }): Promise<void>;
}

export interface ApprovalManagerOptions {
  store: ApprovalStore;
  ownerOpenId: string;
  codex: ApprovalCodexFacade;
  sendCard: ApprovalCardSender["sendApprovalCard"];
  /** Opaque identity for one Codex App Server process/connection. */
  approvalConnectionId?: string;
  now?: () => number;
  randomId?: () => string;
  approvalTtlMs?: number;
}

export type ApprovalActionResult = { accepted: true } | { accepted: false; reason: "malformed" | "not_owner" | "unmapped_chat" | "mismatch" | "expired" | "unresolved" | "unsupported" };

interface PendingApproval {
  approvalConnectionId: string;
  requestId: RequestId;
  requestIdKey: string;
  requestRef: string;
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
  operation: ExactOperation | null;
  expiresAt: number;
  state: "pending" | "resolving" | "resolved" | "responded_needs_repair" | "expired" | "needs_confirmation";
}

interface ExactOperation {
  command: string[];
  /** Only held in short-lived memory; persistence receives its SHA-256 digest. */
  cwd: string;
}

type ResponseFinalization =
  | { state: "responded" }
  | { state: "retryable" | "ambiguous"; error: unknown };

interface PersistedPendingApproval {
  requestId: RequestId;
  requestIdKey: string;
  nonce: string;
  ownerOpenId: string;
  chatId: string;
  projectRef: string;
  threadId: string;
  turnId: string;
  kind: Exclude<ApprovalCardKind, "permissions">;
  method: string;
  availableDecisions: string[];
  expiresAt: number;
}

interface PendingChallenge {
  challengeId: string;
  nonce: string;
  ownerOpenId: string;
  chatId: string;
  projectKey: string;
  projectRef: string;
  threadId: string;
  targetMode: "full-access";
  baseMode: AccessMode;
  expiresAt: number;
  state: "pending" | "resolved" | "expired";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ambiguousResponseWrite(error: unknown): boolean {
  return error instanceof JsonRpcWriteAmbiguousError || (isRecord(error) && error.code === "json_rpc_write_ambiguous");
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requestIdKey(value: RequestId): string {
  return `${typeof value}:${value}`;
}

function approvalRequestRef(approvalConnectionId: string, typedRequestId: string): string {
  return `approval:${createHash("sha256").update(JSON.stringify([approvalConnectionId, typedRequestId])).digest("hex")}`;
}

function projectRef(projectKey: string): string {
  return `project:${createHash("sha256").update(projectKey).digest("hex")}`;
}

function tokenFingerprint(value: string): string {
  // The canonical preimage remains process-local. Its persistent form below
  // is always SHA-256, including absolute paths and assignment values.
  if (/^(?:[A-Za-z_][A-Za-z0-9_]*)(?:token|secret|password|key)?=/iu.test(value)) {
    const [key] = value.split("=", 1);
    return `assignment:${key?.toLowerCase()}:${createHash("sha256").update(value).digest("hex")}`;
  }
  if (/^(?:\/|[A-Za-z]:\\)/u.test(value)) return `path:${createHash("sha256").update(value).digest("hex")}`;
  return `literal:${value}`;
}

function canonicalAbsoluteCwd(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return null;
  if (process.platform === "win32") {
    // A rooted path such as `\repo` still depends on the process drive. Only
    // fully qualified drive or UNC paths are stable enough for an exact rule.
    const driveAbsolute = /^[A-Za-z]:[\\/]/u.test(value);
    const uncAbsolute = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/u.test(value);
    if ((!driveAbsolute && !uncAbsolute) || !win32.isAbsolute(value)) return null;
    // Preserve case: Windows can enable per-directory case sensitivity, and
    // treating distinct spellings as identical would widen an exact rule.
    return win32.normalize(value).replace(/\\/gu, "/");
  }
  if (!posix.isAbsolute(value)) return null;
  return posix.normalize(value);
}

function normalizedCwdFingerprint(cwd: string): string {
  // Never resolve relative paths against the bridge process or synthesize an
  // identity for unknown cwd. Exact rules require an explicit canonical root.
  const canonical = canonicalAbsoluteCwd(cwd);
  if (canonical === null) throw new TypeError("Exact approval rules require an absolute cwd");
  return createHash("sha256").update(canonical).digest("hex");
}

/** Exact, scope-bound fallback-rule key; never use it as an App Server decision. */
export function normalizedOperationFingerprint(input: { projectKey: string; scope: "project" | "session"; cwd: string; command: readonly string[]; method?: string }): string {
  const canonical = JSON.stringify({ project: projectRef(input.projectKey), scope: input.scope, method: input.method ?? "command", cwd: `cwd:${normalizedCwdFingerprint(input.cwd)}`, command: input.command.map(tokenFingerprint) });
  return createHash("sha256").update(canonical).digest("hex");
}

export function matchesOperationFingerprint(stored: string, input: { projectKey: string; scope: "project" | "session"; cwd: string; command: readonly string[]; method?: string }): boolean {
  return stored === normalizedOperationFingerprint(input);
}

function kindForMethod(method: string): ApprovalCardKind | null {
  if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") return "command";
  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") return "file";
  if (method === "item/permissions/requestApproval") return "permissions";
  return null;
}

function inferredDecisions(method: string, kind: ApprovalCardKind, proposedExecpolicyAmendment: unknown): string[] {
  if (method === "item/commandExecution/requestApproval") {
    return ["accept", "acceptForSession", ...(proposedExecpolicyAmendment == null ? [] : ["acceptWithExecpolicyAmendment"]), "decline", "cancel"];
  }
  if (method === "item/fileChange/requestApproval" || method === "execCommandApproval" || method === "applyPatchApproval") {
    return ["accept", "acceptForSession", "decline", "cancel"];
  }
  // Permissions has no decision union, but an empty GrantedPermissionProfile
  // is a typed, non-granting response for deny/cancel.
  if (kind === "permissions") return ["accept", "acceptForSession", "decline", "cancel"];
  return [];
}

function availableDecisions(params: Record<string, unknown>, method: string, kind: ApprovalCardKind, proposedExecpolicyAmendment: unknown): string[] {
  const candidate = params.availableDecisions;
  const raw = Array.isArray(candidate) && candidate.every((entry) => typeof entry === "string")
    ? [...new Set(candidate)] as string[]
    : inferredDecisions(method, kind, proposedExecpolicyAmendment);
  // Generated legacy ReviewDecision unions name the protocol values
  // approved/denied/abort. Cards use canonical capabilities but responseFor
  // translates back to the exact legacy union member.
  if (method !== "execCommandApproval" && method !== "applyPatchApproval") return raw;
  return raw.map((decision) => ({
    approved: "accept",
    approved_for_session: "acceptForSession",
    denied: "decline",
    abort: "cancel",
  })[decision] ?? decision);
}

function summaryFor(kind: ApprovalCardKind, params: Record<string, unknown>): string {
  // Approval reasons can contain commands, paths, prompts, tool output, and
  // secrets. The mobile card intentionally exposes only a fixed category.
  if (kind === "command") return "Codex 请求执行本机操作。";
  if (kind === "file") return "Codex 请求修改项目文件。";
  return "Codex 请求额外权限。";
}

function responseFor(pending: PendingApproval, decision: ApprovalCardButton): ApprovalResponse | null {
  const legacy = pending.method === "execCommandApproval" || pending.method === "applyPatchApproval";
  if (decision === "allow-once" && pending.availableDecisions.includes("accept")) {
    return pending.kind === "permissions"
      ? { permissions: grantedPermissions(pending.requestedPermissions), scope: "turn" }
      : { decision: legacy ? "approved" : "accept" };
  }
  if (decision === "always-allow-exact" && pending.operation !== null && pending.proposedExecpolicyAmendment == null && pending.availableDecisions.includes("accept")) {
    return { decision: legacy ? "approved" : "accept" };
  }
  if (decision === "allow-session" && pending.availableDecisions.includes("acceptForSession")) {
    return pending.kind === "permissions"
      ? { permissions: grantedPermissions(pending.requestedPermissions), scope: "session" }
      : { decision: legacy ? "approved_for_session" : "acceptForSession" };
  }
  if (
    decision === "always-allow" && pending.kind === "command" &&
    pending.proposedExecpolicyAmendment != null && pending.availableDecisions.includes("acceptWithExecpolicyAmendment")
  ) {
    return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: pending.proposedExecpolicyAmendment } } };
  }
  if (decision === "deny" && pending.availableDecisions.includes("decline")) {
    return pending.kind === "permissions" ? { permissions: {}, scope: "turn" } : { decision: legacy ? { denied: { rejection: "Denied by authorized Feishu owner" } } : "decline" };
  }
  if (decision === "cancel" && pending.availableDecisions.includes("cancel")) {
    return pending.kind === "permissions" ? { permissions: {}, scope: "turn" } : { decision: legacy ? "abort" : "cancel" };
  }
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

function grantedPermissions(requested: Record<string, unknown> | null): Record<string, unknown> {
  return requested === null ? {} : Object.fromEntries(Object.entries(requested).filter(([, value]) => value !== null));
}

function operationFor(method: string, params: Record<string, unknown>, mappedCwd: string | null): ExactOperation | null {
  const command = method === "item/commandExecution/requestApproval" && typeof params.command === "string" && params.command.length > 0
    ? [params.command]
    : method === "execCommandApproval" && Array.isArray(params.command) && params.command.every((entry) => typeof entry === "string")
      ? [...params.command] as string[]
      : null;
  if (command === null) return null;
  // Optional/null generated cwd may use the exact active mapping persisted for
  // this request thread. A present but invalid cwd is untrusted and must not be
  // silently replaced by the mapping.
  const candidate = params.cwd === undefined || params.cwd === null ? mappedCwd : params.cwd;
  const cwd = canonicalAbsoluteCwd(candidate);
  return cwd === null ? null : { command, cwd };
}

function exactRuleFingerprint(pending: PendingApproval): string | null {
  if (pending.operation === null) return null;
  return normalizedOperationFingerprint({ projectKey: pending.projectKey, scope: "project", method: pending.method, cwd: pending.operation.cwd, command: pending.operation.command });
}

function hasOnceCapability(pending: PendingApproval): boolean {
  return pending.availableDecisions.includes("accept");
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
  readonly #approvalConnectionId: string;
  readonly #now: () => number;
  readonly #randomId: () => string;
  readonly #approvalTtlMs: number;
  readonly #pending = new Map<string, PendingApproval>();
  readonly #challenges = new Map<string, PendingChallenge>();
  readonly #latestChallengeByProject = new Map<string, string>();

  constructor(options: ApprovalManagerOptions) {
    this.#store = options.store;
    this.#ownerOpenId = options.ownerOpenId;
    this.#codex = options.codex;
    this.#sendCard = options.sendCard;
    this.#approvalConnectionId = options.approvalConnectionId ?? randomUUID();
    if (this.#approvalConnectionId.length === 0) throw new TypeError("approvalConnectionId must be non-empty");
    this.#now = options.now ?? Date.now;
    this.#randomId = options.randomId ?? randomUUID;
    this.#approvalTtlMs = options.approvalTtlMs ?? 60_000;
    this.#recoverPending();
  }

  async onNotification(notification: unknown): Promise<void> {
    if (!isRecord(notification) || typeof notification.method !== "string" || !isRecord(notification.params)) return;
    if (notification.method === "serverRequest/resolved") {
      const rawRequestId = notification.params.requestId;
      if (typeof rawRequestId === "string" || typeof rawRequestId === "number") {
        const pending = this.#pending.get(approvalRequestRef(this.#approvalConnectionId, requestIdKey(rawRequestId)));
        if (pending?.state === "pending") pending.state = "resolved";
      }
      return;
    }
    if (typeof notification.id !== "string" && typeof notification.id !== "number") return;
    const kind = kindForMethod(notification.method);
    if (kind === null) return;
    const params = notification.params;
    const threadId = nonEmptyString(params.threadId) ?? nonEmptyString(params.conversationId);
    const turnId = nonEmptyString(params.turnId) ?? nonEmptyString(params.callId);
    if (threadId === null || turnId === null) return;
    const bound = this.#mappingForThread(threadId);
    if (bound === null) return;
    const key = requestIdKey(notification.id);
    const requestRef = approvalRequestRef(this.#approvalConnectionId, key);
    if (this.#pending.has(requestRef)) return;
    // A restart converts durable incomplete writes to needs_confirmation. A
    // repeated App Server notification with the same id must never revive it
    // into an authorization path or emit a second response.
    if (kind !== "permissions" && this.#store.findOutboundIntent(`feishu-approval:${this.#approvalConnectionId}:${key}`) !== null) return;
    const expiresAt = this.#now() + this.#approvalTtlMs;
    const proposedExecpolicyAmendment = params.proposedExecpolicyAmendment ?? null;
    const operation = operationFor(notification.method, params, bound.cwd);
    const pending: PendingApproval = {
      approvalConnectionId: this.#approvalConnectionId, requestId: notification.id, requestIdKey: key, requestRef,
      nonce: this.#randomId(), ownerOpenId: this.#ownerOpenId,
      chatId: bound.chatId, projectKey: bound.projectKey, threadId, turnId, kind, method: notification.method,
      availableDecisions: availableDecisions(params, notification.method, kind, proposedExecpolicyAmendment), proposedExecpolicyAmendment,
      requestedPermissions: kind === "permissions" && isRecord(params.permissions) ? params.permissions : null,
      operation,
      expiresAt, state: "pending",
    };
    this.#pending.set(requestRef, pending);
    this.#persistPending(pending);
    if (pending.kind === "command" && pending.operation !== null && pending.proposedExecpolicyAmendment == null) {
      const fingerprint = exactRuleFingerprint(pending);
      const rule = fingerprint === null ? null : this.#store.findApprovalRule(projectRef(pending.projectKey), fingerprint);
      if (fingerprint !== null && hasOnceCapability(pending) && rule?.decision === "allow" && rule.protocolMethod === pending.method && rule.decisionFamily === "once") {
        const finalized = await this.#respondAndFinalize(
          pending,
          { decision: pending.method === "execCommandApproval" ? "approved" : "accept" },
          "always-allow-exact-auto",
        );
        if (finalized.state === "responded" || finalized.state === "ambiguous") return;
      }
    }
    try {
      await this.#sendApprovalCard(pending, params);
    } catch (error) {
      this.#pending.delete(requestRef);
      throw error;
    }
  }

  async onCardAction(input: { operatorOpenId: string; chatId: string; action: unknown }): Promise<ApprovalActionResult> {
    if (!isRecord(input.action)) return { accepted: false, reason: "malformed" };
    if (input.action.action === "project-mode-confirm") return this.#confirmProjectMode(input, input.action);
    if (input.action.action === "project-mode-request") {
      const threadId = nonEmptyString(input.action.threadId);
      const ref = nonEmptyString(input.action.projectRef);
      const targetMode = input.action.targetMode;
      const mapping = threadId === null ? null : this.#mappingForThread(threadId);
      if (threadId === null || ref === null || mapping === null || ref !== projectRef(mapping.projectKey) || (targetMode !== "read-only" && targetMode !== "workspace-write" && targetMode !== "full-access")) return { accepted: false, reason: "malformed" };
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
    const pending = this.#pending.get(requestId);
    if (pending === undefined || pending.nonce !== nonce || pending.threadId !== threadId || pending.turnId !== turnId) return { accepted: false, reason: "mismatch" };
    if (input.operatorOpenId !== pending.ownerOpenId) return { accepted: false, reason: "not_owner" };
    if (input.chatId !== pending.chatId || this.#mappingForThread(threadId)?.chatId !== input.chatId) return { accepted: false, reason: "unmapped_chat" };
    if (pending.state !== "pending") return { accepted: false, reason: "unresolved" };
    if (this.#now() >= pending.expiresAt) {
      pending.state = "expired";
      this.#store.appendAuditEvent({ kind: "approval_expired", projectKey: projectRef(pending.projectKey), threadId, chatId: input.chatId, details: { requestId: pending.requestIdKey } });
      return { accepted: false, reason: "expired" };
    }
    if (pending.kind === "permissions" && input.action.permissions !== undefined && !requestedPermissionSubset(input.action.permissions, pending.requestedPermissions)) {
      return { accepted: false, reason: "unsupported" };
    }
    const response = responseFor(pending, decision);
    if (response === null) return { accepted: false, reason: "unsupported" };
    const finalized = await this.#respondAndFinalize(pending, response, decision);
    if (finalized.state === "responded") return { accepted: true };
    throw finalized.error;
  }

  async requestProjectModeChange(input: { operatorOpenId: string; chatId: string; threadId: string; targetMode: AccessMode }): Promise<{ accepted: boolean; needsConfirmation: boolean; challengeId?: string }> {
    const mapping = this.#mappingForThread(input.threadId);
    if (input.operatorOpenId !== this.#ownerOpenId || mapping === null || mapping.chatId !== input.chatId) return { accepted: false, needsConfirmation: false };
    const current = this.#store.findProjectPolicy(mapping.projectKey);
    if (current === null) return { accepted: false, needsConfirmation: false };
    this.#revokeProjectChallenge(mapping.projectKey);
    if (!requireSecondConfirmation(current.accessMode, input.targetMode)) {
      this.#store.saveProjectPolicy({ projectKey: mapping.projectKey, accessMode: input.targetMode, updatedAt: this.#now() });
      this.#store.appendAuditEvent({ kind: "project_mode_changed", projectKey: projectRef(mapping.projectKey), threadId: input.threadId, chatId: input.chatId, details: { targetMode: input.targetMode } });
      return { accepted: true, needsConfirmation: false };
    }
    const challenge: PendingChallenge = { challengeId: this.#randomId(), nonce: this.#randomId(), ownerOpenId: this.#ownerOpenId, chatId: input.chatId, projectKey: mapping.projectKey, projectRef: projectRef(mapping.projectKey), threadId: input.threadId, targetMode: "full-access", baseMode: current.accessMode, expiresAt: this.#now() + 60_000, state: "pending" };
    this.#challenges.set(challenge.challengeId, challenge);
    this.#latestChallengeByProject.set(challenge.projectKey, challenge.challengeId);
    this.#store.createLatestProjectModeChallenge(challenge);
    await this.#sendCard({ chatId: input.chatId, idempotencyKey: `project-mode:${challenge.challengeId}`, card: renderProjectModeConfirmationCard(challenge) });
    return { accepted: true, needsConfirmation: true, challengeId: challenge.challengeId };
  }

  close(): void {
    const failures: unknown[] = [];
    try {
      for (const intent of this.#store.findPendingOutboundIntents("feishu-approval")) {
        if (!intent.idempotencyKey.startsWith(this.#intentPrefix())) continue;
        try {
          this.#store.markOutboundIntentNeedsConfirmation(intent.idempotencyKey);
        } catch (error) {
          failures.push(error);
        }
      }
    } catch (error) {
      failures.push(error);
    }
    for (const pending of this.#pending.values()) {
      if (pending.state === "pending") {
        pending.state = "expired";
        try {
          this.#store.appendAuditEvent({ kind: "approval_needs_confirmation", projectKey: projectRef(pending.projectKey), threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey } });
        } catch (error) {
          failures.push(error);
        }
      }
    }
    for (const challenge of this.#challenges.values()) if (challenge.state === "pending") challenge.state = "expired";
    if (failures.length > 0) throw new AggregateError(failures, "Approval manager close failed");
  }

  /** Sends the mobile project-mode picker for a currently active mapped thread. */
  async sendProjectModeCard(input: { operatorOpenId: string; chatId: string; threadId: string }): Promise<ApprovalActionResult> {
    const mapping = this.#mappingForThread(input.threadId);
    if (input.operatorOpenId !== this.#ownerOpenId) return { accepted: false, reason: "not_owner" };
    if (mapping === null || mapping.chatId !== input.chatId) return { accepted: false, reason: "unmapped_chat" };
    const policy = this.#store.findProjectPolicy(mapping.projectKey);
    if (policy === null) return { accepted: false, reason: "unmapped_chat" };
    await this.#sendCard({ chatId: input.chatId, idempotencyKey: `project-mode-picker:${input.threadId}`, card: renderProjectModeCard({ threadId: input.threadId, projectRef: projectRef(mapping.projectKey), currentMode: policy.accessMode }) });
    return { accepted: true };
  }

  #mappingForThread(threadId: string): { chatId: string; projectKey: string; cwd: string | null } | null {
    const mapping = this.#store.findThreadChatMapping(threadId);
    return mapping?.state === "active" && mapping.threadId === threadId
      ? { chatId: mapping.chatId, projectKey: mapping.projectKey, cwd: mapping.cwd ?? null }
      : null;
  }

  async #respond(requestId: RequestId, response: ApprovalResponse): Promise<void> {
    if (this.#codex.respondToApprovalAsync !== undefined) {
      await this.#codex.respondToApprovalAsync(requestId, response);
      return;
    }
    this.#codex.respondToApproval(requestId, response);
  }

  /** One authorization state machine for manual callbacks and exact-rule auto decisions. */
  async #respondAndFinalize(pending: PendingApproval, response: ApprovalResponse, decision: ApprovalCardButton | "always-allow-exact-auto"): Promise<ResponseFinalization> {
    // Claim before the async transport boundary: a concurrent callback sees
    // `resolving` and cannot write a second response.
    pending.state = "resolving";
    try {
      await this.#respond(pending.requestId, response);
    } catch (error) {
      if (ambiguousResponseWrite(error)) {
        pending.state = "needs_confirmation";
        try {
          if (pending.kind !== "permissions") this.#store.markOutboundIntentNeedsConfirmation(this.#intentKey(pending));
          this.#store.appendAuditEvent({ kind: "approval_needs_confirmation", projectKey: projectRef(pending.projectKey), threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey, phase: "response_write" } });
        } catch {
          // The in-memory terminal state is still the safety boundary.
        }
        return { state: "ambiguous", error };
      }
      pending.state = this.#now() < pending.expiresAt ? "pending" : "expired";
      try {
        this.#store.appendAuditEvent({ kind: "approval_response_retryable", projectKey: projectRef(pending.projectKey), threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey } });
      } catch {
        // A deterministic write failure must retain the card/retry path even
        // when audit persistence is temporarily unavailable.
      }
      return { state: "retryable", error };
    }

    // Callback success is the authorization boundary. Bookkeeping can be
    // repaired, but can never place this request back into `pending`.
    pending.state = "responded_needs_repair";
    try {
      this.#completePending(pending, { decision });
      if (decision === "always-allow-exact" && pending.operation !== null) {
        const fingerprint = exactRuleFingerprint(pending);
        if (fingerprint !== null) this.#store.saveApprovalRule({ projectRef: projectRef(pending.projectKey), fingerprint, decision: "allow", protocolMethod: pending.method, decisionFamily: "once", createdAt: this.#now() });
      }
      this.#store.appendAuditEvent({ kind: "approval_resolved", projectKey: projectRef(pending.projectKey), threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey, decision } });
      pending.state = "resolved";
    } catch {
      // Restart recovery converts the persisted incomplete intent to
      // needs_confirmation; do not write to App Server a second time.
    }
    return { state: "responded" };
  }

  async #sendApprovalCard(pending: PendingApproval, params: Record<string, unknown>): Promise<void> {
    await this.#sendCard({
      chatId: pending.chatId,
      idempotencyKey: `approval:${pending.requestRef}:${pending.nonce}`,
      card: renderApprovalCard({ requestId: pending.requestRef, nonce: pending.nonce, threadId: pending.threadId, turnId: pending.turnId, kind: pending.kind,
        availableDecisions: pending.availableDecisions, proposedExecpolicyAmendment: pending.proposedExecpolicyAmendment,
        canPersistExactRule: pending.operation !== null && pending.proposedExecpolicyAmendment == null,
        expiresAt: pending.expiresAt, summary: summaryFor(pending.kind, params) }),
    });
  }

  #intentKey(pending: Pick<PendingApproval, "approvalConnectionId" | "requestIdKey">): string {
    return `feishu-approval:${pending.approvalConnectionId}:${pending.requestIdKey}`;
  }

  #intentPrefix(): string {
    return `feishu-approval:${this.#approvalConnectionId}:`;
  }

  #persistPending(pending: PendingApproval): void {
    // Permission profiles may carry filesystem roots. They are intentionally
    // not persisted; a restart treats them as confirmation-required instead
    // of retaining raw paths solely to retry a grant.
    if (pending.kind === "permissions") return;
    const payload: PersistedPendingApproval = {
      requestId: pending.requestId, requestIdKey: pending.requestIdKey, nonce: pending.nonce, ownerOpenId: pending.ownerOpenId,
      chatId: pending.chatId, projectRef: projectRef(pending.projectKey), threadId: pending.threadId, turnId: pending.turnId,
      kind: pending.kind, method: pending.method, availableDecisions: pending.availableDecisions, expiresAt: pending.expiresAt,
    };
    this.#store.recordOutboundIntent({ idempotencyKey: this.#intentKey(pending), kind: "feishu-approval", payload });
  }

  #completePending(pending: PendingApproval, result: unknown): void {
    if (pending.kind !== "permissions") this.#store.completeOutboundIntent(this.#intentKey(pending), result, this.#now());
  }

  #recoverPending(): void {
    for (const intent of this.#store.findPendingOutboundIntents("feishu-approval")) {
      // A restarted process cannot know whether the App Server still accepts
      // its old server request. Preserve no authorization across that gap.
      this.#store.markOutboundIntentNeedsConfirmation(intent.idempotencyKey);
    }
  }

  #revokeProjectChallenge(projectKey: string): void {
    const latest = this.#latestChallengeByProject.get(projectKey);
    if (latest !== undefined) {
      const challenge = this.#challenges.get(latest);
      if (challenge?.state === "pending") challenge.state = "expired";
    }
    this.#latestChallengeByProject.delete(projectKey);
    this.#store.revokeLatestProjectModeChallenge(projectRef(projectKey));
  }

  async #confirmProjectMode(input: { operatorOpenId: string; chatId: string }, action: Record<string, unknown>): Promise<ApprovalActionResult> {
    const challengeId = nonEmptyString(action.challengeId);
    const nonce = nonEmptyString(action.nonce);
    const threadId = nonEmptyString(action.threadId);
    const ref = nonEmptyString(action.projectRef);
    if (challengeId === null || nonce === null || threadId === null || ref === null || action.targetMode !== "full-access") return { accepted: false, reason: "malformed" };
    const challenge = this.#challenges.get(challengeId);
    if (challenge === undefined || challenge.nonce !== nonce || challenge.threadId !== threadId || challenge.projectRef !== ref || challenge.targetMode !== "full-access") return { accepted: false, reason: "mismatch" };
    if (input.operatorOpenId !== challenge.ownerOpenId) return { accepted: false, reason: "not_owner" };
    if (input.chatId !== challenge.chatId || this.#mappingForThread(threadId)?.chatId !== input.chatId) return { accepted: false, reason: "unmapped_chat" };
    if (challenge.state !== "pending") return { accepted: false, reason: "unresolved" };
    if (this.#latestChallengeByProject.get(challenge.projectKey) !== challengeId) return { accepted: false, reason: "mismatch" };
    if (this.#now() >= challenge.expiresAt) {
      challenge.state = "expired";
      return { accepted: false, reason: "expired" };
    }
    const now = this.#now();
    const consumed = this.#store.consumeLatestChallengeAndCompareSetPolicy({ ...challenge, targetMode: "full-access", now });
    if (!consumed) return { accepted: false, reason: "mismatch" };
    challenge.state = "resolved";
    this.#latestChallengeByProject.delete(challenge.projectKey);
    this.#store.appendAuditEvent({ kind: "project_mode_changed", projectKey: projectRef(challenge.projectKey), threadId, chatId: input.chatId, details: { targetMode: "full-access", challengeId } });
    return { accepted: true };
  }
}

function isApprovalButton(value: unknown): value is ApprovalCardButton {
  return value === "allow-once" || value === "allow-session" || value === "always-allow" || value === "always-allow-exact" || value === "deny" || value === "cancel";
}
