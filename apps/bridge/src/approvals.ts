import { createHash, randomUUID } from "node:crypto";
import { realpath as filesystemRealpath } from "node:fs/promises";
import { posix, win32 } from "node:path";

import { JsonRpcWriteAmbiguousError } from "@codex-feishu/codex/json-rpc-client";
import type { AccessMode } from "@codex-feishu/core/contracts";
import { redactSecretsForFeishu } from "@codex-feishu/core/redaction";
import type { SyncStore } from "@codex-feishu/core/store";
import {
  renderApprovalCard,
  renderApprovalTerminalCard,
  renderProjectModeConfirmationCard,
  renderProjectModeCard,
  type ApprovalCard,
  type ApprovalCardButton,
  type ApprovalCardKind,
  type ApprovalTerminalStatus,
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

type ApprovalStore = Pick<SyncStore, "findThreadChatMapping" | "findProjectPolicy" | "saveProjectPolicy" | "appendAuditEvent" | "recordApprovalIntent" | "findApprovalIntent" | "completeApprovalIntent" | "findPendingApprovalIntents" | "releaseUnsentApprovalIntent" | "recordApprovalCardDelivery" | "listUnterminalizedApprovalCardDeliveries" | "markApprovalCardTerminalUpdated" | "markApprovalTurnCompleted" | "listUnfinishedApprovalTurnCards" | "markApprovalTurnCardUpdated" | "markPendingApprovalGenerationNeedsConfirmation" | "markApprovalIntentNeedsConfirmation" | "claimExactApprovalResponse" | "markExactApprovalResponseWritten" | "commitExactRuleFromApproval" | "revokeExactApprovalCommit" | "revokeExactApprovalGeneration" | "createLatestProjectModeChallenge" | "consumeLatestChallengeAndCompareSetPolicy" | "revokeLatestProjectModeChallenge" | "findApprovalRule">;
type RequestId = string | number;
type ApprovalResponse = Record<string, unknown>;
const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1_000;

export interface ApprovalCodexFacade {
  respondToApproval(requestId: RequestId, response: ApprovalResponse): void;
  respondToApprovalAsync?(requestId: RequestId, response: ApprovalResponse): Promise<void>;
}

export interface ApprovalCardSender {
  sendApprovalCard(input: { chatId: string; card: ApprovalCard; idempotencyKey: string }): Promise<void | { messageId: string; cardId: string }>;
}

export interface ApprovalManagerOptions {
  store: ApprovalStore;
  ownerOpenId: string;
  codex: ApprovalCodexFacade;
  sendCard: ApprovalCardSender["sendApprovalCard"];
  updateCard?(input: { messageId: string; cardId: string; card: ApprovalCard }): Promise<void>;
  /** Opaque identity for one Codex App Server process/connection. */
  approvalConnectionId?: string;
  /** Explicit authority to fail-close one known disconnected generation. */
  recoverApprovalConnectionId?: string;
  /** Filesystem canonicalization boundary; injectable for deterministic tests. */
  realpath?: ApprovalCwdRealpath;
  /** Maximum time spent resolving one local exact cwd snapshot. */
  realpathDeadlineMs?: number;
  now?: () => number;
  randomId?: () => string;
  approvalTtlMs?: number;
  /** Lets Feishu finish the card-action callback before mutating its card. */
  cardActionSettleDelayMs?: number;
}

export type ApprovalActionResult = { accepted: true } | { accepted: false; reason: "malformed" | "not_owner" | "unmapped_chat" | "mismatch" | "expired" | "unresolved" | "unsupported" };

interface PendingApproval {
  approvalGenerationRef: string;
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
  mapping: ActiveMapping;
  expiresAt: number;
  cardMessageId: string | null;
  cardId: string | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  state: "preparing" | "pending" | "validating" | "resolving" | "resolved" | "responded_needs_repair" | "expired" | "needs_confirmation";
}

interface ActiveMapping {
  chatId: string;
  projectKey: string;
  cwd: string | null;
}

interface ExactOperation {
  command: string[];
  /** Only held in short-lived memory; persistence receives its SHA-256 digest. */
  cwd: TrustedCanonicalCwd;
  cwdSource: { kind: "request"; value: string } | { kind: "mapping" };
}

export interface TrustedCanonicalCwd {
  readonly path: string;
}

export type ApprovalCwdRealpath = (cwd: string, signal?: AbortSignal) => Promise<string>;
const defaultApprovalRealpath: ApprovalCwdRealpath = (cwd) => filesystemRealpath(cwd);

class ApprovalRealpathDeadlineError extends Error {
  constructor() {
    super("Approval cwd realpath deadline exceeded");
    this.name = "ApprovalRealpathDeadlineError";
  }
}

function isApprovalRealpathDeadlineError(error: unknown): error is ApprovalRealpathDeadlineError {
  return error instanceof ApprovalRealpathDeadlineError;
}

function realpathWithDeadline(realpath: ApprovalCwdRealpath, deadlineMs: number): ApprovalCwdRealpath {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new TypeError("realpathDeadlineMs must be a positive finite number");
  }
  return (cwd: string): Promise<string> => new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort();
      clearTimeout(timer);
      reject(new ApprovalRealpathDeadlineError());
    }, deadlineMs);
    timer.unref();
    void Promise.resolve().then(() => realpath(cwd, controller.signal)).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const trustedCanonicalCwds = new WeakSet<TrustedCanonicalCwd>();

type ResponseFinalization =
  | { state: "responded" }
  | { state: "unresolved" }
  | { state: "retryable" | "ambiguous"; error: unknown };

interface PersistedPendingApproval {
  approvalGenerationRef: string;
  requestRef: string;
  requestId: RequestId;
  requestIdKey: string;
  nonce: string;
  ownerOpenId: string;
  chatId: string;
  projectRef: string;
  threadId: string;
  turnId: string;
  kind: ApprovalCardKind;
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

function validatedApprovalGeneration(value: string): string {
  if (!/^[\x21-\x7e]{1,256}$/u.test(value)) {
    throw new TypeError("approvalConnectionId must be 1-256 visible ASCII characters");
  }
  return value;
}

export function approvalGenerationRef(approvalConnectionId: string): string {
  const generation = validatedApprovalGeneration(approvalConnectionId);
  return `approval-generation:${createHash("sha256").update(JSON.stringify(["codex-app-server-approval-generation-v1", generation])).digest("hex")}`;
}

function approvalRequestRef(generationRef: string, typedRequestId: string): string {
  return `approval-request:${createHash("sha256").update(JSON.stringify(["codex-app-server-approval-request-v1", generationRef, typedRequestId])).digest("hex")}`;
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

function canonicalRealpathResult(value: unknown): string | null {
  const canonical = canonicalAbsoluteCwd(value);
  if (canonical === null || typeof value !== "string") return null;
  const spelling = process.platform === "win32" ? value.replace(/\\/gu, "/") : value;
  return canonical === spelling ? canonical : null;
}

/**
 * Resolves one request/mapping cwd at the filesystem boundary. Failures and
 * non-native/non-canonical resolver results deliberately disable local rules.
 */
export async function resolveTrustedCanonicalCwd(
  value: unknown,
  realpath: ApprovalCwdRealpath = defaultApprovalRealpath,
): Promise<TrustedCanonicalCwd | null> {
  if (canonicalAbsoluteCwd(value) === null || typeof value !== "string") return null;
  try {
    const canonical = canonicalRealpathResult(await realpath(value));
    if (canonical === null) return null;
    const trusted = Object.freeze({ path: canonical });
    trustedCanonicalCwds.add(trusted);
    return trusted;
  } catch (error) {
    if (isApprovalRealpathDeadlineError(error)) throw error;
    return null;
  }
}

function normalizedCwdFingerprint(cwd: TrustedCanonicalCwd): string {
  if (!trustedCanonicalCwds.has(cwd)) {
    throw new TypeError("Exact approval rules require a trusted canonical cwd");
  }
  return createHash("sha256").update(cwd.path).digest("hex");
}

/** Exact, scope-bound fallback-rule key; never use it as an App Server decision. */
export function normalizedOperationFingerprint(input: { projectKey: string; scope: "project" | "session"; cwd: TrustedCanonicalCwd; command: readonly string[]; method?: string }): string {
  const canonical = JSON.stringify({ identity: "filesystem-realpath-v1", project: projectRef(input.projectKey), scope: input.scope, method: input.method ?? "command", cwd: `cwd:${normalizedCwdFingerprint(input.cwd)}`, command: input.command.map(tokenFingerprint) });
  return createHash("sha256").update(canonical).digest("hex");
}

export function matchesOperationFingerprint(stored: string, input: { projectKey: string; scope: "project" | "session"; cwd: TrustedCanonicalCwd; command: readonly string[]; method?: string }): boolean {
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
  if (kind === "command") {
    const rawCommand = typeof params.command === "string"
      ? params.command
      : Array.isArray(params.command) && params.command.every((part) => typeof part === "string")
        ? params.command.join(" ")
        : null;
    if (rawCommand !== null && rawCommand.trim().length > 0) {
      const command = redactSecretsForFeishu(rawCommand.trim());
      const longestBacktickRun = Math.max(0, ...Array.from(command.matchAll(/`+/gu), (match) => match[0].length));
      const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
      return `Codex 请求执行命令：\n\n${fence}shell\n${command}\n${fence}`;
    }
    return "Codex 请求执行本机操作。";
  }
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

async function operationFor(
  method: string,
  params: Record<string, unknown>,
  mappedCwd: string | null,
  realpath: ApprovalCwdRealpath,
): Promise<ExactOperation | null> {
  // A cwd belonging to a container/remote execution environment is not a
  // bridge-host filesystem identity and cannot authorize a host-local rule.
  if (method === "item/commandExecution/requestApproval" && params.environmentId != null) return null;
  const command = method === "item/commandExecution/requestApproval" && typeof params.command === "string" && params.command.length > 0
    ? [params.command]
    : method === "execCommandApproval" && Array.isArray(params.command) && params.command.every((entry) => typeof entry === "string")
      ? [...params.command] as string[]
      : null;
  if (command === null) return null;
  // Optional/null generated cwd may use the exact active mapping persisted for
  // this request thread. A present but invalid cwd is untrusted and must not be
  // silently replaced by the mapping.
  let candidate: unknown;
  let cwdSource: ExactOperation["cwdSource"];
  if (params.cwd === undefined || params.cwd === null) {
    candidate = mappedCwd;
    cwdSource = { kind: "mapping" };
  } else {
    if (typeof params.cwd !== "string") return null;
    candidate = params.cwd;
    cwdSource = { kind: "request", value: params.cwd };
  }
  const cwd = await resolveTrustedCanonicalCwd(candidate, realpath);
  if (cwd === null) return null;
  return {
    command,
    cwd,
    cwdSource,
  };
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
  readonly #updateCard: ApprovalManagerOptions["updateCard"];
  readonly #approvalGenerationRef: string;
  readonly #realpath: ApprovalCwdRealpath;
  readonly #now: () => number;
  readonly #randomId: () => string;
  readonly #approvalTtlMs: number;
  readonly #cardActionSettleDelayMs: number;
  readonly #pending = new Map<string, PendingApproval>();
  readonly #challenges = new Map<string, PendingChallenge>();
  readonly #latestChallengeByProject = new Map<string, string>();
  readonly #postActionCardTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #reconciliationTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ApprovalManagerOptions) {
    this.#store = options.store;
    this.#ownerOpenId = options.ownerOpenId;
    this.#codex = options.codex;
    this.#sendCard = options.sendCard;
    this.#updateCard = options.updateCard;
    this.#approvalGenerationRef = approvalGenerationRef(options.approvalConnectionId ?? randomUUID());
    this.#realpath = realpathWithDeadline(options.realpath ?? defaultApprovalRealpath, options.realpathDeadlineMs ?? 5_000);
    this.#now = options.now ?? Date.now;
    this.#randomId = options.randomId ?? randomUUID;
    this.#approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.#cardActionSettleDelayMs = options.cardActionSettleDelayMs ?? 500;
    if (options.recoverApprovalConnectionId !== undefined) {
      const recoveredGenerationRef = approvalGenerationRef(options.recoverApprovalConnectionId);
      this.#store.revokeExactApprovalGeneration(recoveredGenerationRef, "disconnected_generation", this.#now());
      this.#store.markPendingApprovalGenerationNeedsConfirmation(recoveredGenerationRef);
    }
  }

  async onNotification(notification: unknown): Promise<void> {
    if (!isRecord(notification) || typeof notification.method !== "string" || !isRecord(notification.params)) return;
    if (notification.method === "turn/completed") {
      const threadId = nonEmptyString(notification.params.threadId);
      const turn = notification.params.turn;
      const turnId = isRecord(turn) ? nonEmptyString(turn.id) : null;
      const mapping = threadId === null ? null : this.#mappingForThread(threadId);
      if (turnId !== null && mapping !== null) await this.onTurnCompleted({ chatId: mapping.chatId, turnId });
      return;
    }
    if (notification.method === "serverRequest/resolved") {
      const rawRequestId = notification.params.requestId;
      if (typeof rawRequestId === "string" || typeof rawRequestId === "number") {
        const requestRef = approvalRequestRef(this.#approvalGenerationRef, requestIdKey(rawRequestId));
        const failures: unknown[] = [];
        try {
          this.#store.revokeExactApprovalCommit(requestRef, this.#approvalGenerationRef, "server_resolved", this.#now());
        } catch (error) {
          failures.push(error);
        }
        try {
          const intent = this.#store.findApprovalIntent(requestRef, this.#approvalGenerationRef);
          if (intent?.state === "pending") {
            this.#store.completeApprovalIntent(requestRef, this.#approvalGenerationRef, { decision: "server_resolved" }, this.#now());
          }
        } catch (error) {
          failures.push(error);
        }
        const pending = this.#pending.get(requestRef);
        if (pending?.state === "preparing" || pending?.state === "pending" || pending?.state === "validating" || pending?.state === "resolving" || pending?.state === "responded_needs_repair") {
          pending.state = "resolved";
          await this.#terminalizeCard(pending, "expired");
        }
        if (failures.length > 0) throw new AggregateError(failures, "Approval server resolution failed");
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
    const requestRef = approvalRequestRef(this.#approvalGenerationRef, key);
    if (this.#pending.has(requestRef)) return;
    // Any existing durable row owns or previously owned this exact request.
    // A repeated notification must never revive it into an authorization path
    // or emit a second response.
    if (this.#store.findApprovalIntent(requestRef, this.#approvalGenerationRef) !== null) return;
    const expiresAt = this.#now() + this.#approvalTtlMs;
    const proposedExecpolicyAmendment = params.proposedExecpolicyAmendment ?? null;
    const pending: PendingApproval = {
      approvalGenerationRef: this.#approvalGenerationRef, requestId: notification.id, requestIdKey: key, requestRef,
      nonce: this.#randomId(), ownerOpenId: this.#ownerOpenId,
      chatId: bound.chatId, projectKey: bound.projectKey, threadId, turnId, kind, method: notification.method,
      availableDecisions: availableDecisions(params, notification.method, kind, proposedExecpolicyAmendment), proposedExecpolicyAmendment,
      requestedPermissions: kind === "permissions" && isRecord(params.permissions) ? params.permissions : null,
      operation: null,
      mapping: bound,
      expiresAt, cardMessageId: null, cardId: null, expiryTimer: null, state: "preparing",
    };
    // Reserve before filesystem I/O so duplicate notifications and
    // serverRequest/resolved share one authorization lifecycle.
    this.#pending.set(requestRef, pending);
    try {
      pending.operation = proposedExecpolicyAmendment === null
        ? await operationFor(notification.method, params, bound.cwd, this.#realpath)
        : null;
    } catch (error) {
      if (!isApprovalRealpathDeadlineError(error)) throw error;
      pending.state = "resolved";
      return;
    }
    if (!this.#applyFence(pending, "preparing")) return;
    pending.state = "pending";
    if (pending.operation !== null) {
      const matches = await this.#operationSnapshotMatchesBeforeResponse(pending);
      if (matches === null) return;
      if (!this.#applyFence(pending, "pending")) return;
      if (!matches) pending.operation = null;
    }
    if (!this.#persistPending(pending)) {
      pending.state = "resolved";
      return;
    }
    if (pending.kind === "command" && pending.operation !== null && pending.proposedExecpolicyAmendment == null) {
      const fingerprint = exactRuleFingerprint(pending);
      const rule = fingerprint === null ? null : this.#store.findApprovalRule(projectRef(pending.projectKey), fingerprint);
      if (fingerprint !== null && hasOnceCapability(pending) && rule?.decision === "allow" && rule.protocolMethod === pending.method && rule.decisionFamily === "once") {
        const matches = await this.#operationSnapshotMatchesBeforeResponse(pending);
        if (matches === null) return;
        if (!this.#applyFence(pending, "pending")) return;
        if (matches) {
          const finalized = await this.#respondAndFinalize(
            pending,
            { decision: pending.method === "execCommandApproval" ? "approved" : "accept" },
            "always-allow-exact-auto",
          );
          if (finalized.state === "responded" || finalized.state === "ambiguous") return;
        } else {
          pending.operation = null;
        }
      }
    }
    if (pending.operation !== null) {
      const matches = await this.#operationSnapshotMatchesBeforeResponse(pending);
      if (matches === null) return;
      if (!this.#applyFence(pending, "pending")) return;
      if (!matches) pending.operation = null;
    }
    if (!this.#applyFence(pending, "pending")) return;
    try {
      const delivery = await this.#sendApprovalCard(pending, params);
      if (delivery !== undefined && typeof delivery.messageId === "string" && delivery.messageId.length > 0 && typeof delivery.cardId === "string" && delivery.cardId.length > 0) {
        pending.cardMessageId = delivery.messageId;
        pending.cardId = delivery.cardId;
        this.#store.recordApprovalCardDelivery(pending.requestRef, pending.approvalGenerationRef, delivery.messageId, delivery.cardId);
        this.#scheduleExpiry(pending);
      }
      this.#applyFence(pending, "pending");
    } catch (error) {
      this.#pending.delete(requestRef);
      this.#store.releaseUnsentApprovalIntent(requestRef, this.#approvalGenerationRef);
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
      this.#revokePending(pending, "expired", "expired");
      this.#store.appendAuditEvent({ kind: "approval_expired", projectKey: projectRef(pending.projectKey), threadId, chatId: input.chatId, details: { requestId: pending.requestIdKey } });
      this.#schedulePostActionCardUpdate(pending, "expired");
      return { accepted: false, reason: "expired" };
    }
    if (pending.kind === "permissions" && input.action.permissions !== undefined && !requestedPermissionSubset(input.action.permissions, pending.requestedPermissions)) {
      return { accepted: false, reason: "unsupported" };
    }
    if (decision === "always-allow-exact") {
      // Claim before filesystem I/O so concurrent button deliveries cannot
      // both cross the final authorization fence.
      pending.state = "validating";
      const matches = await this.#operationSnapshotMatchesBeforeResponse(pending);
      if (matches === null) return { accepted: false, reason: "unresolved" };
      if (!this.#applyFence(pending, "validating")) {
        if (this.#now() >= pending.expiresAt) return { accepted: false, reason: "expired" };
        if (!this.#mappingMatches(pending)) return { accepted: false, reason: "unsupported" };
        return { accepted: false, reason: "unresolved" };
      }
      if (!matches || this.#now() >= pending.expiresAt) {
        pending.operation = null;
        if (this.#now() < pending.expiresAt) pending.state = "pending";
        else this.#revokePending(pending, "expired", "expired");
        return { accepted: false, reason: matches ? "expired" : "unsupported" };
      }
      pending.state = "pending";
    }
    const response = responseFor(pending, decision);
    if (response === null) return { accepted: false, reason: "unsupported" };
    const finalized = await this.#respondAndFinalize(pending, response, decision);
    if (finalized.state === "responded") {
      this.#schedulePostActionCardUpdate(pending, terminalStatus(decision));
      return { accepted: true };
    }
    if (finalized.state === "unresolved") return { accepted: false, reason: "unresolved" };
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
    if (this.#reconciliationTimer !== null) clearTimeout(this.#reconciliationTimer);
    this.#reconciliationTimer = null;
    for (const timer of this.#postActionCardTimers.values()) clearTimeout(timer);
    this.#postActionCardTimers.clear();
    try {
      this.#store.revokeExactApprovalGeneration(this.#approvalGenerationRef, "close", this.#now());
    } catch (error) {
      failures.push(error);
    }
    try {
      this.#store.markPendingApprovalGenerationNeedsConfirmation(this.#approvalGenerationRef);
    } catch (error) {
      failures.push(error);
    }
    for (const pending of this.#pending.values()) {
      if (pending.expiryTimer !== null) clearTimeout(pending.expiryTimer);
      pending.expiryTimer = null;
      if (pending.state === "preparing" || pending.state === "pending" || pending.state === "validating" || pending.state === "resolving" || pending.state === "responded_needs_repair") {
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

  async reconcileApprovalCards(): Promise<void> {
    if (this.#reconciliationTimer !== null) clearTimeout(this.#reconciliationTimer);
    this.#reconciliationTimer = null;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const delivery of this.#store.listUnterminalizedApprovalCardDeliveries()) {
      if (delivery.state === "pending" && delivery.expiresAt > this.#now()) {
        nextExpiry = Math.min(nextExpiry, delivery.expiresAt);
        continue;
      }
      if (delivery.state === "pending") {
        try {
          this.#store.markApprovalIntentNeedsConfirmation(delivery.requestRef, delivery.approvalGenerationRef);
        } catch {
          continue;
        }
      }
      if (this.#updateCard === undefined) continue;
      try {
        await this.#updateCard({
          messageId: delivery.messageId,
          cardId: delivery.cardId,
          card: renderApprovalTerminalCard({ status: terminalStatusFromResult(delivery.state, delivery.result) }),
        });
        this.#store.markApprovalCardTerminalUpdated(delivery.requestRef, delivery.approvalGenerationRef);
      } catch {
        nextExpiry = Math.min(nextExpiry, this.#now() + 60_000);
      }
    }
    if (Number.isFinite(nextExpiry)) {
      this.#reconciliationTimer = setTimeout(() => {
        this.#reconciliationTimer = null;
        void this.reconcileApprovalCards();
      }, Math.max(0, nextExpiry - this.#now()));
      this.#reconciliationTimer.unref();
    }
    await this.#reconcileFinishedApprovalTurnCards();
  }

  async onTurnCompleted(input: { chatId: string; turnId: string }): Promise<void> {
    this.#store.markApprovalTurnCompleted(input.chatId, input.turnId);
    await this.#reconcileFinishedApprovalTurnCards();
  }

  async #reconcileFinishedApprovalTurnCards(): Promise<void> {
    for (const delivery of this.#store.listUnfinishedApprovalTurnCards()) {
      const postActionTimer = this.#postActionCardTimers.get(delivery.requestRef);
      if (postActionTimer !== undefined) clearTimeout(postActionTimer);
      this.#postActionCardTimers.delete(delivery.requestRef);
      if (this.#updateCard === undefined) continue;
      try {
        await this.#updateCard({
          messageId: delivery.messageId,
          cardId: delivery.cardId,
          card: renderApprovalTerminalCard({ status: "allowed", taskFinished: true }),
        });
        this.#store.markApprovalTurnCardUpdated(delivery.requestRef, delivery.approvalGenerationRef);
      } catch {
        this.#scheduleReconciliationRetry();
      }
    }
  }

  #mappingForThread(threadId: string): { chatId: string; projectKey: string; cwd: string | null } | null {
    const mapping = this.#store.findThreadChatMapping(threadId);
    return mapping?.state === "active" && mapping.threadId === threadId
      ? { chatId: mapping.chatId, projectKey: mapping.projectKey, cwd: mapping.cwd ?? null }
      : null;
  }

  #mappingMatches(pending: PendingApproval): boolean {
    const current = this.#mappingForThread(pending.threadId);
    return current !== null && current.chatId === pending.mapping.chatId &&
      current.projectKey === pending.mapping.projectKey && current.cwd === pending.mapping.cwd;
  }

  #revokePending(
    pending: PendingApproval,
    reason: "expired" | "resolved",
    durableReason: string,
  ): void {
    pending.state = reason;
    this.#store.revokeExactApprovalCommit(
      pending.requestRef,
      pending.approvalGenerationRef,
      durableReason,
      this.#now(),
    );
    const intent = this.#store.findApprovalIntent(pending.requestRef, pending.approvalGenerationRef);
    if (intent?.state === "pending") {
      this.#store.markApprovalIntentNeedsConfirmation(pending.requestRef, pending.approvalGenerationRef);
    }
  }

  #applyFence(pending: PendingApproval, expectedState: PendingApproval["state"]): boolean {
    if (pending.state !== expectedState) return false;
    if (this.#now() >= pending.expiresAt) {
      this.#revokePending(pending, "expired", "expired");
      return false;
    }
    if (!this.#mappingMatches(pending)) {
      this.#revokePending(pending, "resolved", "mapping_changed");
      return false;
    }
    const intent = this.#store.findApprovalIntent(pending.requestRef, pending.approvalGenerationRef);
    if (intent !== null && intent.state !== "pending") {
      this.#store.revokeExactApprovalCommit(
        pending.requestRef,
        pending.approvalGenerationRef,
        "generation_inactive",
        this.#now(),
      );
      pending.state = intent.state === "needs_confirmation" ? "needs_confirmation" : "resolved";
      return false;
    }
    return true;
  }

  #terminalizeExact(pending: PendingApproval, reason: string): void {
    try {
      this.#store.revokeExactApprovalCommit(
        pending.requestRef,
        pending.approvalGenerationRef,
        reason,
        this.#now(),
      );
      const intent = this.#store.findApprovalIntent(pending.requestRef, pending.approvalGenerationRef);
      if (intent?.state === "pending") {
        this.#store.markApprovalIntentNeedsConfirmation(pending.requestRef, pending.approvalGenerationRef);
      }
    } catch {
      // Response success is already terminal in memory. Explicit close or
      // disconnected-generation recovery can retry the durable cleanup.
    }
    if (pending.state !== "resolved" && pending.state !== "expired") {
      pending.state = "needs_confirmation";
    }
  }

  async #respond(requestId: RequestId, response: ApprovalResponse): Promise<void> {
    if (this.#codex.respondToApprovalAsync !== undefined) {
      await this.#codex.respondToApprovalAsync(requestId, response);
      return;
    }
    this.#codex.respondToApproval(requestId, response);
  }

  async #operationSnapshotMatchesBeforeResponse(pending: PendingApproval): Promise<boolean | null> {
    try {
      return await this.#operationSnapshotMatches(pending);
    } catch (error) {
      if (!isApprovalRealpathDeadlineError(error)) throw error;
      this.#revokePending(pending, "resolved", "realpath_deadline");
      return null;
    }
  }

  async #operationSnapshotMatches(pending: PendingApproval): Promise<boolean> {
    const operation = pending.operation;
    if (operation === null) return false;
    const mappingBefore = this.#mappingForThread(pending.threadId);
    if (mappingBefore === null || mappingBefore.chatId !== pending.chatId || mappingBefore.projectKey !== pending.projectKey) return false;
    const source = operation.cwdSource.kind === "request" ? operation.cwdSource.value : mappingBefore.cwd;
    const current = await resolveTrustedCanonicalCwd(source, this.#realpath);
    const mappingAfter = this.#mappingForThread(pending.threadId);
    return current !== null && current.path === operation.cwd.path &&
      mappingAfter !== null && mappingAfter.chatId === mappingBefore.chatId &&
      mappingAfter.projectKey === mappingBefore.projectKey && mappingAfter.cwd === mappingBefore.cwd;
  }

  /** One authorization state machine for manual callbacks and exact-rule auto decisions. */
  async #respondAndFinalize(pending: PendingApproval, response: ApprovalResponse, decision: ApprovalCardButton | "always-allow-exact-auto"): Promise<ResponseFinalization> {
    // Claim before the async transport boundary: a concurrent callback sees
    // `resolving` and cannot write a second response.
    pending.state = "resolving";
    const exactOperation = decision === "always-allow-exact" ? pending.operation : null;
    const ownerToken = exactOperation === null ? null : this.#randomId();
    const operationFingerprint = exactOperation === null ? null : exactRuleFingerprint(pending);
    const mappingCwdFingerprint = exactOperation === null
      ? null
      : createHash("sha256").update(pending.mapping.cwd ?? "").digest("hex");
    if (exactOperation !== null && ownerToken !== null && operationFingerprint !== null && mappingCwdFingerprint !== null) {
      const claim = this.#store.claimExactApprovalResponse({
        requestRef: pending.requestRef,
        approvalGenerationRef: pending.approvalGenerationRef,
        ownerToken,
        projectKey: pending.projectKey,
        projectRef: projectRef(pending.projectKey),
        threadId: pending.threadId,
        chatId: pending.chatId,
        expectedMappingCwd: pending.mapping.cwd ?? "",
        mappingCwdFingerprint,
        operationFingerprint,
        protocolMethod: pending.method,
        expiresAt: pending.expiresAt,
        now: this.#now(),
      });
      if (!claim.claimed) {
        pending.state = "resolved";
        return { state: "unresolved" };
      }
    }
    try {
      await this.#respond(pending.requestId, response);
    } catch (error) {
      // Server resolution or shutdown can win while the transport write is
      // pending. A later deterministic rejection must not revive that card.
      if (pending.state !== "resolving") return { state: "retryable", error };
      if (ambiguousResponseWrite(error)) {
        if (ownerToken !== null) this.#terminalizeExact(pending, "response_write_ambiguous");
        else pending.state = "needs_confirmation";
        try {
          this.#store.markApprovalIntentNeedsConfirmation(pending.requestRef, pending.approvalGenerationRef);
          this.#store.appendAuditEvent({ kind: "approval_needs_confirmation", projectKey: projectRef(pending.projectKey), threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey, phase: "response_write" } });
        } catch {
          // The in-memory terminal state is still the safety boundary.
        }
        return { state: "ambiguous", error };
      }
      if (ownerToken !== null) {
        this.#terminalizeExact(pending, "response_write_failed");
        return { state: "retryable", error };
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

    const responseFence = pending.state;
    try {
      if (responseFence === "resolving" && !this.#applyFence(pending, "resolving")) {
        if (ownerToken !== null) this.#terminalizeExact(pending, "post_response_fence");
        return { state: "responded" };
      }
    } catch {
      pending.state = "responded_needs_repair";
      if (ownerToken !== null) this.#terminalizeExact(pending, "post_response_fence_failed");
      return { state: "responded" };
    }
    if (ownerToken !== null) {
      try {
        if (!this.#store.markExactApprovalResponseWritten(
          pending.requestRef,
          pending.approvalGenerationRef,
          ownerToken,
          this.#now(),
        )) {
          this.#terminalizeExact(pending, "response_written_bookkeeping_lost");
          return { state: "responded" };
        }
      } catch {
        this.#terminalizeExact(pending, "response_written_bookkeeping_failed");
        return { state: "responded" };
      }
    }
    if (responseFence !== "resolving" && responseFence !== "resolved") return { state: "responded" };

    // Callback success is the authorization boundary. Bookkeeping can be
    // repaired, but can never place this request back into `pending`.
    pending.state = "responded_needs_repair";
    if (ownerToken !== null && exactOperation !== null && mappingCwdFingerprint !== null) {
      try {
        if (responseFence !== "resolving" || !this.#applyFence(pending, "responded_needs_repair")) {
          this.#terminalizeExact(pending, "terminal");
          return { state: "responded" };
        }
        const source = exactOperation.cwdSource.kind === "request"
          ? exactOperation.cwdSource.value
          : pending.mapping.cwd;
        const finalCwd = await resolveTrustedCanonicalCwd(source, this.#realpath);
        if (!this.#applyFence(pending, "responded_needs_repair")) {
          this.#terminalizeExact(pending, "terminal");
          return { state: "responded" };
        }
        if (finalCwd === null) {
          this.#terminalizeExact(pending, "cwd_unavailable");
          return { state: "responded" };
        }
        const finalOperationFingerprint = normalizedOperationFingerprint({
          projectKey: pending.projectKey,
          scope: "project",
          method: pending.method,
          cwd: finalCwd,
          command: exactOperation.command,
        });
        let committed = false;
        let terminalReason = "commit_failed";
        try {
          const result = this.#store.commitExactRuleFromApproval({
            requestRef: pending.requestRef,
            approvalGenerationRef: pending.approvalGenerationRef,
            ownerToken,
            projectKey: pending.projectKey,
            projectRef: projectRef(pending.projectKey),
            threadId: pending.threadId,
            chatId: pending.chatId,
            expectedMappingCwd: pending.mapping.cwd ?? "",
            mappingCwdFingerprint,
            finalOperationFingerprint,
            protocolMethod: pending.method,
            now: this.#now(),
          });
          committed = result.committed;
          if (!result.committed) terminalReason = `commit_${result.reason}`;
        } catch {
          // The response is already written; a failed transaction must remain
          // terminal and must never fall back to direct rule persistence.
        }
        if (committed) pending.state = "resolved";
        else this.#terminalizeExact(pending, terminalReason);
        try {
          this.#store.appendAuditEvent({ kind: "approval_resolved", projectKey: projectRef(pending.projectKey), threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey, decision } });
        } catch {
          // Audit is post-transaction bookkeeping. It cannot revoke committed
          // authority or reopen the successful App Server response.
        }
      } catch {
        this.#terminalizeExact(pending, "finalization_failed");
      }
      return { state: "responded" };
    }
    try {
      this.#completePending(pending, { decision });
      this.#store.appendAuditEvent({ kind: "approval_resolved", projectKey: projectRef(pending.projectKey), threadId: pending.threadId, chatId: pending.chatId, details: { requestId: pending.requestIdKey, decision } });
      pending.state = "resolved";
    } catch {
      // Close or explicit disconnected-generation recovery can convert the
      // persisted remainder to needs_confirmation; never write a second time.
    }
    return { state: "responded" };
  }

  async #sendApprovalCard(pending: PendingApproval, params: Record<string, unknown>): Promise<void | { messageId: string; cardId: string }> {
    return this.#sendCard({
      chatId: pending.chatId,
      idempotencyKey: `approval:${pending.requestRef}:${pending.nonce}`,
      card: renderApprovalCard({ requestId: pending.requestRef, nonce: pending.nonce, threadId: pending.threadId, turnId: pending.turnId, kind: pending.kind,
        availableDecisions: pending.availableDecisions, proposedExecpolicyAmendment: pending.proposedExecpolicyAmendment,
        canPersistExactRule: pending.operation !== null && pending.proposedExecpolicyAmendment == null,
        expiresAt: pending.expiresAt, summary: summaryFor(pending.kind, params) }),
    });
  }

  #scheduleExpiry(pending: PendingApproval): void {
    if (pending.expiryTimer !== null) clearTimeout(pending.expiryTimer);
    const delay = Math.max(0, pending.expiresAt - this.#now());
    pending.expiryTimer = setTimeout(() => {
      pending.expiryTimer = null;
      void this.#expireVisibleApproval(pending);
    }, delay);
    pending.expiryTimer.unref();
  }

  async #expireVisibleApproval(pending: PendingApproval): Promise<void> {
    if (pending.state !== "pending" || this.#now() < pending.expiresAt) return;
    try {
      this.#revokePending(pending, "expired", "expired");
      this.#store.appendAuditEvent({
        kind: "approval_expired",
        projectKey: projectRef(pending.projectKey),
        threadId: pending.threadId,
        chatId: pending.chatId,
        details: { requestId: pending.requestIdKey },
      });
    } catch {
      // The visible card must still be made non-actionable when durable
      // bookkeeping has already reached an equivalent terminal state.
    }
    await this.#terminalizeCard(pending, "expired");
  }

  async #terminalizeCard(pending: PendingApproval, status: ApprovalTerminalStatus): Promise<void> {
    const postActionTimer = this.#postActionCardTimers.get(pending.requestRef);
    if (postActionTimer !== undefined) clearTimeout(postActionTimer);
    this.#postActionCardTimers.delete(pending.requestRef);
    if (pending.expiryTimer !== null) clearTimeout(pending.expiryTimer);
    pending.expiryTimer = null;
    if (pending.cardMessageId === null || pending.cardId === null || this.#updateCard === undefined) return;
    try {
      const persisted = this.#store.findApprovalIntent(pending.requestRef, pending.approvalGenerationRef);
      const taskFinished = isRecord(persisted?.payload) && persisted.payload.turnCompleted === 1;
      await this.#updateCard({ messageId: pending.cardMessageId, cardId: pending.cardId, card: renderApprovalTerminalCard({ status, taskFinished }) });
      this.#store.markApprovalCardTerminalUpdated(pending.requestRef, pending.approvalGenerationRef);
      if (taskFinished) this.#store.markApprovalTurnCardUpdated(pending.requestRef, pending.approvalGenerationRef);
    } catch {
      // Visual feedback is best-effort and must never undo or replay a Codex
      // approval response that already crossed the transport boundary.
      this.#scheduleReconciliationRetry();
    }
  }

  #schedulePostActionCardUpdate(pending: PendingApproval, status: ApprovalTerminalStatus): void {
    if (pending.expiryTimer !== null) clearTimeout(pending.expiryTimer);
    pending.expiryTimer = null;
    if (pending.cardMessageId === null || pending.cardId === null || this.#updateCard === undefined) return;
    const previous = this.#postActionCardTimers.get(pending.requestRef);
    if (previous !== undefined) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.#postActionCardTimers.delete(pending.requestRef);
      void this.#terminalizeCard(pending, status);
    }, this.#cardActionSettleDelayMs);
    timer.unref();
    this.#postActionCardTimers.set(pending.requestRef, timer);
  }

  #scheduleReconciliationRetry(): void {
    if (this.#reconciliationTimer !== null) return;
    this.#reconciliationTimer = setTimeout(() => {
      this.#reconciliationTimer = null;
      void this.reconcileApprovalCards();
    }, 60_000);
    this.#reconciliationTimer.unref();
  }

  #persistPending(pending: PendingApproval): boolean {
    // Only capability metadata is durable. Requested permission profiles and
    // their filesystem roots remain process-local.
    const payload: PersistedPendingApproval = {
      approvalGenerationRef: pending.approvalGenerationRef, requestRef: pending.requestRef,
      requestId: pending.requestId, requestIdKey: pending.requestIdKey, nonce: pending.nonce, ownerOpenId: pending.ownerOpenId,
      chatId: pending.chatId, projectRef: projectRef(pending.projectKey), threadId: pending.threadId, turnId: pending.turnId,
      kind: pending.kind, method: pending.method, availableDecisions: pending.availableDecisions, expiresAt: pending.expiresAt,
    };
    return this.#store.recordApprovalIntent({ requestRef: pending.requestRef, approvalGenerationRef: pending.approvalGenerationRef, payload }).inserted;
  }

  #completePending(pending: PendingApproval, result: unknown): void {
    const completed = this.#store.completeApprovalIntent(pending.requestRef, pending.approvalGenerationRef, result, this.#now());
    if (!completed.completed) throw new Error("Approval intent lost its pending transition");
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

function terminalStatus(decision: ApprovalCardButton): ApprovalTerminalStatus {
  if (decision === "deny") return "denied";
  if (decision === "cancel") return "cancelled";
  return "allowed";
}

function terminalStatusFromResult(state: "pending" | "completed" | "needs_confirmation", result: unknown): ApprovalTerminalStatus {
  if (state !== "completed") return "expired";
  const decision = isRecord(result) ? result.decision : null;
  if (decision === "deny") return "denied";
  if (decision === "cancel") return "cancelled";
  if (decision === "server_resolved") return "expired";
  return "allowed";
}
