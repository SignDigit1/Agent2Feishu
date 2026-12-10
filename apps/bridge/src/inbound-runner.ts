import type { InboundFeishuAttachment, InboundFeishuMessage } from "@codex-feishu/core/contracts";
import type { AccessMode } from "@codex-feishu/core/contracts";
import { redactForFeishu } from "@codex-feishu/core/redaction";
import type { OutboundIntent, SyncStore } from "@codex-feishu/core/store";
import type { LocalAttachment } from "@codex-feishu/feishu/media";
import { randomUUID } from "node:crypto";
import { toTurnPolicy } from "./approvals.js";

import { isSafetyReviewError, processStageForItem, type DesktopOutboundSender, type DesktopReplyStream } from "./orchestrator.js";

type ThreadStatus = { type: "idle" | "active" | string };

export interface InboundCodexFacade {
  readThread(threadId: string): Promise<{ thread: { id: string; cwd: string; status: ThreadStatus } }>;
  resumeThread(input: { threadId: string }): Promise<{ thread: { id: string; cwd: string; status: ThreadStatus } }>;
  startTurn(input: {
    threadId: string;
    clientUserMessageId: string;
    input: InboundUserInput[];
    cwd: string;
    approvalPolicy: "untrusted" | "on-request";
    sandboxPolicy:
      | { type: "readOnly"; networkAccess: boolean }
      | { type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean }
      | { type: "dangerFullAccess" };
    model?: string;
    effort?: string;
    serviceTier?: string;
  }): Promise<{ turn: { id: string; status?: string } }>;
  interruptTurn(threadId: string, turnId: string): Promise<unknown>;
}

export type InboundUserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "localImage"; path: string };

export interface InboundMediaFacade {
  preflightAttachments(message: InboundFeishuMessage): void;
  downloadAttachments(message: InboundFeishuMessage, turnId: string): Promise<LocalAttachment[]>;
  cleanupAttachments(turnId: string): Promise<void>;
}

type InboundStore = Pick<
  SyncStore,
  | "bindUiInputTurn"
  | "bindInboundTurnAttempt"
  | "claimInboundFeishuAttempt"
  | "claimOutboundIntentAttempt"
  | "completeInboundQueueAttempt"
  | "completeOutboundIntent"
  | "findActiveThreadByChatId"
  | "findThreadChatMapping"
  | "findOutboundIntent"
  | "findPendingOutboundIntents"
  | "findProjectPolicy"
  | "findThreadModelPreference"
  | "markOutboundIntentAttemptNeedsConfirmation"
  | "discardPendingInputsBefore"
  | "listPendingInputThreadIds"
  | "claimPendingInputForUi"
  | "claimNextPendingInputForUi"
  | "resetPendingInputFromUi"
  | "markPendingInputUiIssued"
  | "finishPendingInputUiWithoutTurn"
  | "markPendingInputUiNeedsConfirmation"
  | "renewOutboundIntentAttempt"
  | "resetOutboundIntentAttempt"
  | "takeOverOutboundIntentAttempt"
  | "updatePendingOutboundIntentAttemptPayload"
  | "appendAuditEvent"
>;

export interface InboundRunnerNotice {
  kind: "inbound_rejected" | "inbound_needs_confirmation";
  reason: "outbound_only" | "unmapped_or_inactive" | "ambiguous_start";
  threadId?: string;
  chatId?: string;
}

export interface InboundRunnerOptions {
  store: InboundStore;
  codex: InboundCodexFacade;
  compatibility: { mode: "full" | "outbound-only" };
  sender: Pick<DesktopOutboundSender, "createReplyStream">;
  media?: InboundMediaFacade;
  notice?(notice: InboundRunnerNotice): void;
  now?(): number;
  leaseMs?: number;
  heartbeatMs?: number;
  /** Only production after acquiring the Hook IPC singleton may revoke a live lease. */
  recoveryAuthority?: boolean;
  /** One-time transport cutover; older commands require manual confirmation. */
  desktopInputNotBefore?: number;
  uiDelivery?: { usesThreadQueue?: boolean; send(input: {
    threadId: string;
    text: string;
    cwd: string;
    clientUserMessageId: string;
    approvalPolicy: "untrusted" | "on-request";
    sandboxPolicy:
      | { type: "readOnly"; networkAccess: boolean }
      | { type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean }
      | { type: "dangerFullAccess" };
    model?: string;
    effort?: string;
    serviceTier?: string;
  }): Promise<{ status: "sent" | "steered"; turnId: string } | { status: "rejected"; reason: string } | { status: "accepted" } | { status: "retryable" } | { status: "ambiguous" }> };
  onUiTurnBound?(input: { threadId: string; turnId: string; sourceMessageId: string }): void;
}

export type InboundMessageResult =
  | { accepted: true; state: "started" | "queued" | "steered"; threadId: string; turnId?: string }
  | { accepted: false; reason: "duplicate" | "outbound_only" | "unmapped_or_inactive" | "needs_confirmation" | "missing_policy" | "missing_cwd" | "control_rejected" };

export interface InboundMessageOptions {
  /** The task was created on this connection and has no rollout to resume yet. */
  freshThreadId?: string;
}

export type StopResult =
  | { interrupted: true; turnId: string }
  | { interrupted: false; reason: "not_bridge_owned" | "stale_turn" };

interface TurnIntentPayload {
  phase: "starting" | "stream_reserved" | "running" | "queued";
  messageId: string;
  threadId: string;
  chatId: string;
  projectKey: string;
  text: string;
  attachments: InboundFeishuAttachment[];
  continuation: string;
  clientUserMessageId: string;
  turnId?: string;
}

interface ActiveFeishuTurn {
  intentKey: string;
  stream: DesktopReplyStream;
  threadId: string;
}

interface ProvisionalFeishuTurn extends ActiveFeishuTurn {
  ownerToken: string;
  payload: TurnIntentPayload;
}

type EarlyNotification =
  | { type: "delta"; turnId: string; delta: string }
  | { type: "process"; turnId: string; summaryDelta?: string; stage?: string }
  | { type: "completed"; turnId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function turnIntentFrom(intent: OutboundIntent): TurnIntentPayload | null {
  if (intent.kind !== "feishu-turn" || !isRecord(intent.payload)) return null;
  const payload = intent.payload;
  if (
    (payload.phase !== "starting" && payload.phase !== "stream_reserved" && payload.phase !== "running" && payload.phase !== "queued") ||
    typeof payload.messageId !== "string" ||
    typeof payload.threadId !== "string" ||
    typeof payload.chatId !== "string" ||
    typeof payload.projectKey !== "string" ||
    typeof payload.text !== "string" ||
    !Array.isArray(payload.attachments)
  ) {
    return null;
  }
  return {
    phase: payload.phase,
    messageId: payload.messageId,
    threadId: payload.threadId,
    chatId: payload.chatId,
    projectKey: payload.projectKey,
    text: payload.text,
    attachments: payload.attachments as InboundFeishuAttachment[],
    continuation: typeof payload.continuation === "string" ? payload.continuation : payload.text,
    clientUserMessageId: typeof payload.clientUserMessageId === "string" ? payload.clientUserMessageId : `feishu:${payload.messageId}`,
    ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
  };
}

function textInput(text: string): { type: "text"; text: string; text_elements: [] } {
  return { type: "text", text, text_elements: [] };
}

function attachmentDescriptor(attachment: InboundFeishuAttachment): string {
  const parts = [attachment.name || "file"];
  if (attachment.mimeType !== null) parts.push(attachment.mimeType || "application/octet-stream");
  if (attachment.sizeBytes !== null) parts.push(`${attachment.sizeBytes} bytes`);
  return `附件（尚未下载）：${parts.join(" · ")}`;
}

function normalizedAttachment(attachment: InboundFeishuAttachment): InboundFeishuAttachment {
  const normalize = (value: string): string => redactForFeishu(value.split(/[\r\n\u0000-\u001f]/u, 1)[0]!.trim()).slice(0, 180);
  return {
    ...attachment,
    name: normalize(attachment.name) || "file",
    mimeType: attachment.mimeType === null ? null : normalize(attachment.mimeType) || "application/octet-stream",
  };
}

function inputFor(message: InboundFeishuMessage, localAttachments?: LocalAttachment[]): InboundUserInput[] {
  const input: InboundUserInput[] = [textInput(message.text)];
  if (localAttachments === undefined) {
    for (const attachment of message.attachments.map(normalizedAttachment)) input.push(textInput(attachmentDescriptor(attachment)));
    return input;
  }
  for (const attachment of localAttachments) {
    if (attachment.kind === "image") input.push({ type: "localImage", path: attachment.path });
    else input.push(textInput(`请读取本地附件：${attachment.path}`));
  }
  return input;
}

/** The exact durable safe-point prompt; attachment-only messages stay non-empty. */
function continuationFor(message: InboundFeishuMessage): string {
  return [message.text.trim(), ...message.attachments.map(normalizedAttachment).map(attachmentDescriptor)].filter((part) => part.length > 0).join("\n\n");
}

function isDefiniteStartRejection(error: unknown): boolean {
  if (!isRecord(error)) return false;
  // JSON-RPC standard request/parameter/method errors mean the server has
  // definitively rejected the request; only transport silence is ambiguous.
  if (typeof error.code === "number" && (error.code === -32600 || error.code === -32601 || error.code === -32602)) return true;
  if (typeof error.status === "number" && error.status >= 400 && error.status < 500) return true;
  return typeof error.code === "string" && /invalid|reject|denied|unsupported|not.?found/i.test(error.code);
}

function isActiveWriterConflict(error: unknown): boolean {
  return error instanceof Error && /already has an active writer/i.test(error.message);
}

function policyFor(accessMode: AccessMode, cwd: string): Pick<Parameters<InboundCodexFacade["startTurn"]>[0], "approvalPolicy" | "sandboxPolicy"> {
  return toTurnPolicy(accessMode, cwd);
}

/**
 * Runs only messages that Task 6 has already admitted. It still rechecks the
 * mapping immediately before every local Codex operation so frozen/inactive
 * mappings cannot race their way into a turn.
 */
export class InboundRunner {
  readonly #store: InboundStore;
  readonly #codex: InboundCodexFacade;
  readonly #compatibility: InboundRunnerOptions["compatibility"];
  readonly #sender: InboundRunnerOptions["sender"];
  readonly #media: InboundMediaFacade | undefined;
  readonly #notice: (notice: InboundRunnerNotice) => void;
  readonly #uiDelivery: InboundRunnerOptions["uiDelivery"];
  readonly #desktopInputNotBefore: number;
  readonly #onUiTurnBound: NonNullable<InboundRunnerOptions["onUiTurnBound"]>;
  readonly #now: () => number;
  readonly #leaseMs: number;
  readonly #heartbeatMs: number;
  readonly #recoveryAuthority: boolean;
  readonly #ownerToken = randomUUID();
  readonly #threadTails = new Map<string, Promise<unknown>>();
  readonly #activeTurns = new Map<string, ActiveFeishuTurn>();
  readonly #provisionals = new Map<string, ProvisionalFeishuTurn>();
  readonly #earlyNotifications = new Map<string, EarlyNotification[]>();
  readonly #heartbeats = new Map<string, ReturnType<typeof setInterval>>();
  readonly #queuedInputRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: InboundRunnerOptions) {
    this.#store = options.store;
    this.#codex = options.codex;
    this.#compatibility = options.compatibility;
    this.#sender = options.sender;
    this.#media = options.media;
    this.#notice = options.notice ?? (() => undefined);
    this.#uiDelivery = options.uiDelivery;
    this.#desktopInputNotBefore = options.desktopInputNotBefore ?? 0;
    this.#onUiTurnBound = options.onUiTurnBound ?? (() => undefined);
    this.#now = options.now ?? (() => Date.now());
    this.#leaseMs = options.leaseMs ?? 30_000;
    this.#heartbeatMs = options.heartbeatMs ?? 10_000;
    this.#recoveryAuthority = options.recoveryAuthority ?? false;
    this.recover();
  }

  recover(): { needsConfirmation: number } {
    let needsConfirmation = 0;
    for (const intent of this.#store.findPendingOutboundIntents("feishu-turn")) {
      const payload = turnIntentFrom(intent);
      const lifecyclePayload = isRecord(intent.payload) ? intent.payload : null;
      if (lifecyclePayload?.phase !== "starting" && lifecyclePayload?.phase !== "stream_reserved" && lifecyclePayload?.phase !== "running") continue;
      const recoveryInput = {
        intent: { idempotencyKey: intent.idempotencyKey, kind: intent.kind, payload: intent.payload, createdAt: intent.createdAt },
        ownerToken: this.#ownerToken,
        now: this.#now(),
        leaseExpiresAt: this.#now() + this.#leaseMs,
      };
      const claim = this.#recoveryAuthority
        ? this.#store.takeOverOutboundIntentAttempt(recoveryInput)
        : this.#store.claimOutboundIntentAttempt(recoveryInput);
      // A live runner owns the lease: never let a second constructor turn its
      // active request into needs_confirmation.
      if (!claim.acquired) continue;
      this.#store.markOutboundIntentAttemptNeedsConfirmation(intent.idempotencyKey, this.#ownerToken);
      if (payload !== null) {
        this.#store.appendAuditEvent({
          kind: "feishu_inbound_needs_confirmation",
          threadId: payload.threadId,
          chatId: payload.chatId,
          projectKey: payload.projectKey,
          details: { messageId: payload.messageId, phase: payload.phase },
        });
        this.#notice({ kind: "inbound_needs_confirmation", reason: "ambiguous_start", threadId: payload.threadId, chatId: payload.chatId });
      } else {
        this.#notice({ kind: "inbound_needs_confirmation", reason: "ambiguous_start" });
      }
      needsConfirmation += 1;
    }
    return { needsConfirmation };
  }

  async recoverQueuedInputs(): Promise<void> {
    if (!this.#uiDelivery?.usesThreadQueue) this.#store.discardPendingInputsBefore(this.#now() - 12 * 60 * 60 * 1_000);
    for (const threadId of this.#store.listPendingInputThreadIds()) {
      await this.#serialize(threadId, async () => this.#deliverNextQueuedInput(threadId));
    }
  }

  async onMessage(message: InboundFeishuMessage, options: InboundMessageOptions = {}): Promise<InboundMessageResult> {
    const mapping = this.#store.findActiveThreadByChatId(message.chatId);
    if (mapping === null) {
      this.#notice({ kind: "inbound_rejected", reason: "unmapped_or_inactive", chatId: message.chatId });
      return { accepted: false, reason: "unmapped_or_inactive" };
    }
    if (this.#compatibility.mode !== "full") {
      this.#store.appendAuditEvent({
        kind: "feishu_inbound_rejected",
        threadId: mapping.threadId,
        chatId: mapping.chatId,
        projectKey: mapping.projectKey,
        details: { reason: "outbound_only", messageId: message.messageId },
      });
      this.#notice({ kind: "inbound_rejected", reason: "outbound_only", threadId: mapping.threadId, chatId: mapping.chatId });
      return { accepted: false, reason: "outbound_only" };
    }
    if (this.#store.findProjectPolicy(mapping.projectKey) === null) return { accepted: false, reason: "missing_policy" };
    if (typeof mapping.cwd !== "string" || mapping.cwd.length === 0) return { accepted: false, reason: "missing_cwd" };
    return this.#serialize(mapping.threadId, async () => this.#route(message, options));
  }

  async stop(threadId: string, expectedTurnId: string): Promise<StopResult> {
    const active = this.#activeTurns.get(threadId);
    if (active === undefined) return { interrupted: false, reason: "not_bridge_owned" };
    const turnId = this.#turnIdFor(active.intentKey);
    if (expectedTurnId !== turnId) return { interrupted: false, reason: "stale_turn" };
    await this.#codex.interruptTurn(threadId, turnId);
    return { interrupted: true, turnId };
  }

  async onNotification(notification: unknown): Promise<void> {
    if (!isRecord(notification) || !isRecord(notification.params) || typeof notification.method !== "string") return;
    const params = notification.params;
    if (notification.method === "item/reasoning/summaryTextDelta") {
      if (typeof params.turnId !== "string" || typeof params.delta !== "string") return;
      const active = this.#activeTurns.get(params.turnId);
      if (active !== undefined) await active.stream.updateProcess?.({ summaryDelta: params.delta });
      else if (typeof params.threadId === "string" && this.#provisionals.has(params.threadId)) {
        this.#bufferEarly(params.threadId, { type: "process", turnId: params.turnId, summaryDelta: params.delta });
      }
      return;
    }
    if (notification.method === "item/started" || notification.method === "item/completed") {
      if (typeof params.turnId !== "string") return;
      const stage = processStageForItem(params.item, notification.method === "item/completed");
      if (stage === null) return;
      const active = this.#activeTurns.get(params.turnId);
      if (active !== undefined) await active.stream.updateProcess?.({ stage });
      else if (typeof params.threadId === "string" && this.#provisionals.has(params.threadId)) {
        this.#bufferEarly(params.threadId, { type: "process", turnId: params.turnId, stage });
      }
      return;
    }
    if (notification.method === "item/agentMessage/delta") {
      if (typeof params.turnId !== "string" || typeof params.delta !== "string") return;
      const active = this.#activeTurns.get(params.turnId);
      if (active !== undefined) await active.stream.append(params.delta);
      else if (typeof params.threadId === "string" && this.#provisionals.has(params.threadId)) this.#bufferEarly(params.threadId, { type: "delta", turnId: params.turnId, delta: params.delta });
      return;
    }
    const turn = params.turn;
    if (notification.method !== "turn/completed" || !isRecord(turn) || typeof turn.id !== "string") return;
    // Safety review is a human decision, not a safe point for queued input.
    // The outbound orchestrator owns its notice; do not overwrite it as success.
    if (isSafetyReviewError(turn.error)) {
      const active = this.#activeTurns.get(turn.id);
      if (active !== undefined) {
        this.#activeTurns.delete(turn.id);
        this.#activeTurns.delete(active.threadId);
      }
      return;
    }
    const threadId = typeof turn.threadId === "string" ? turn.threadId : typeof params.threadId === "string" ? params.threadId : undefined;
    const origin = this.#store.findOutboundIntent(`feishu-origin:${turn.id}`);
    if (origin === null || origin.kind !== "feishu-origin" || !isRecord(origin.payload) || typeof origin.payload.intentKey !== "string") {
      if (threadId !== undefined && this.#provisionals.has(threadId)) this.#bufferEarly(threadId, { type: "completed", turnId: turn.id });
      else if (threadId !== undefined) await this.#deliverNextQueuedInput(threadId);
      return;
    }
    const active = this.#activeTurns.get(turn.id);
    if (active !== undefined) {
      await active.stream.finish();
      this.#activeTurns.delete(turn.id);
      this.#activeTurns.delete(active.threadId);
    }
    this.#store.completeOutboundIntent(origin.payload.intentKey, { terminal: "turn/completed", turnId: turn.id });
    if (this.#media !== undefined && typeof origin.payload.messageId === "string") {
      await this.#media.cleanupAttachments(`feishu:${origin.payload.messageId}`);
    }
    if (threadId !== undefined) await this.#deliverNextQueuedInput(threadId);
  }

  async #deliverNextQueuedInput(threadId: string): Promise<void> {
    if (this.#uiDelivery === undefined) return;
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping?.state !== "active" || typeof mapping.cwd !== "string" || mapping.cwd.length === 0) return;
    const policy = this.#store.findProjectPolicy(mapping.projectKey);
    if (policy === null) return;
    let claimed = this.#store.claimNextPendingInputForUi({ threadId, ownerToken: this.#ownerToken, now: this.#now() });
    while (claimed !== null && claimed.createdAt < this.#desktopInputNotBefore) {
      this.#store.markPendingInputUiNeedsConfirmation(claimed.messageId, this.#ownerToken);
      claimed = this.#store.claimNextPendingInputForUi({ threadId, ownerToken: this.#ownerToken, now: this.#now() });
    }
    if (claimed === null) return;
    const taskPreference = this.#store.findThreadModelPreference(threadId);
    const result = await this.#uiDelivery.send({
      threadId,
      text: claimed.text,
      cwd: mapping.cwd,
      clientUserMessageId: `feishu:${claimed.messageId}`,
      ...(taskPreference === null ? {} : {
        model: taskPreference.model,
        ...(taskPreference.reasoningEffort === null ? {} : { effort: taskPreference.reasoningEffort }),
        ...(taskPreference.serviceTier === null ? {} : { serviceTier: taskPreference.serviceTier }),
      }),
      ...policyFor(policy.accessMode, mapping.cwd),
    });
    if (result.status === "sent" || result.status === "accepted") {
      if (!this.#store.markPendingInputUiIssued(claimed.messageId, this.#ownerToken, this.#now())) {
        this.#store.markPendingInputUiNeedsConfirmation(claimed.messageId, this.#ownerToken);
      } else if (result.status === "sent") {
        const binding = this.#store.bindUiInputTurn({ threadId, turnId: result.turnId, prompt: claimed.text, now: this.#now() });
        if (binding === null) this.#store.markPendingInputUiNeedsConfirmation(claimed.messageId, this.#ownerToken);
        else this.#onUiTurnBound({ threadId, turnId: result.turnId, sourceMessageId: claimed.messageId });
      }
      return;
    }
    if (result.status === "steered" || result.status === "rejected") {
      this.#store.finishPendingInputUiWithoutTurn(claimed.messageId, this.#ownerToken, this.#now());
      return;
    }
    if (result.status === "retryable") {
      this.#store.resetPendingInputFromUi(claimed.messageId, this.#ownerToken);
      this.#scheduleQueuedInputRetry(threadId);
    }
    else this.#store.markPendingInputUiNeedsConfirmation(claimed.messageId, this.#ownerToken);
  }

  #scheduleQueuedInputRetry(threadId: string): void {
    if (this.#queuedInputRetryTimers.has(threadId)) return;
    const timer = setTimeout(() => {
      this.#queuedInputRetryTimers.delete(threadId);
      void this.#serialize(threadId, async () => this.#deliverNextQueuedInput(threadId)).catch(() => undefined);
    }, 1_000);
    timer.unref();
    this.#queuedInputRetryTimers.set(threadId, timer);
  }

  #bufferEarly(threadId: string, notification: EarlyNotification): void {
    const pending = this.#earlyNotifications.get(threadId) ?? [];
    pending.push(notification);
    this.#earlyNotifications.set(threadId, pending);
  }

  async #drainEarly(threadId: string, turnId: string): Promise<void> {
    const pending = this.#earlyNotifications.get(threadId) ?? [];
    // Other, uncorrelated desktop notifications must never be reassociated
    // with a later Feishu start on this thread.
    this.#earlyNotifications.delete(threadId);
    for (const entry of pending) {
      if (entry.turnId !== turnId) continue;
      if (entry.type === "delta") {
        await this.#activeTurns.get(turnId)?.stream.append(entry.delta);
      } else if (entry.type === "process") {
        await this.#activeTurns.get(turnId)?.stream.updateProcess?.({ summaryDelta: entry.summaryDelta, stage: entry.stage });
      } else {
        await this.onNotification({ method: "turn/completed", params: { threadId, turn: { id: turnId } } });
      }
    }
  }

  async #route(message: InboundFeishuMessage, options: InboundMessageOptions): Promise<InboundMessageResult> {
    const mapping = this.#store.findActiveThreadByChatId(message.chatId);
    if (mapping === null) {
      this.#notice({ kind: "inbound_rejected", reason: "unmapped_or_inactive", chatId: message.chatId });
      return { accepted: false, reason: "unmapped_or_inactive" };
    }
    if (this.#store.findProjectPolicy(mapping.projectKey) === null) return { accepted: false, reason: "missing_policy" };
    if (typeof mapping.cwd !== "string" || mapping.cwd.length === 0) return { accepted: false, reason: "missing_cwd" };
    this.#media?.preflightAttachments(message);
    let intentKey = `feishu-turn:${message.messageId}`;
    const attachments = message.attachments.map(normalizedAttachment);
    const intent: TurnIntentPayload = {
      phase: "starting",
      messageId: message.messageId,
      threadId: mapping.threadId,
      chatId: mapping.chatId,
      projectKey: mapping.projectKey,
      text: message.text,
      attachments,
      continuation: continuationFor(message),
      clientUserMessageId: `feishu:${message.messageId}`,
    };
    const claim = this.#store.claimInboundFeishuAttempt({
      intent: { idempotencyKey: intentKey, kind: "feishu-turn", payload: intent, createdAt: message.createdAt },
      eventId: message.eventId,
      messageId: message.messageId,
      ownerToken: this.#ownerToken,
      now: this.#now(),
      leaseExpiresAt: this.#now() + this.#leaseMs,
    });
    intentKey = claim.intent.idempotencyKey;
    if (claim.intent.state === "needs_confirmation") return { accepted: false, reason: "needs_confirmation" };
    if (!claim.acquired || !claim.isNew) return { accepted: false, reason: "duplicate" };
    if (message.createdAt < this.#desktopInputNotBefore) {
      this.#needsConfirmation(intentKey, mapping, intent);
      return { accepted: false, reason: "needs_confirmation" };
    }
    this.#startHeartbeat(intentKey);
    const attachmentTurnId = intent.clientUserMessageId;
    let downloadedAttachments: LocalAttachment[] | undefined;
    let retainDownloadedAttachments = false;
    const cleanupDownloaded = async (): Promise<void> => {
      const attachmentsToClean = downloadedAttachments;
      downloadedAttachments = undefined;
      await this.#cleanupDownloaded(attachmentTurnId, attachmentsToClean);
    };
    try {
      if (this.#uiDelivery?.usesThreadQueue && message.attachments.length === 0 && options.freshThreadId !== mapping.threadId) {
        return await this.#queueClaimThenUi(intentKey, intent, mapping, message);
      }
      let observed: Awaited<ReturnType<InboundCodexFacade["readThread"]>>;
      try {
        observed = await this.#codex.readThread(mapping.threadId);
      } catch (error) {
        if (isActiveWriterConflict(error)) return this.#queueClaimThenUi(intentKey, intent, mapping, message);
        throw error;
      }
      if (observed.thread.id !== mapping.threadId) throw new Error("App Server returned a different thread");
      if (!this.#sameActiveMapping(mapping)) return this.#resetAndReject(intentKey, mapping, "unmapped_or_inactive");
      if (observed.thread.status.type === "active" || this.#activeTurns.has(mapping.threadId)) return this.#queueClaimThenUi(intentKey, intent, mapping, message);

      if (options.freshThreadId !== mapping.threadId) {
        let resumed: Awaited<ReturnType<InboundCodexFacade["resumeThread"]>>;
        try {
          resumed = await this.#codex.resumeThread({ threadId: mapping.threadId });
        } catch (error) {
          // A separate Codex desktop connection may acquire the task between
          // thread/read and thread/resume. Preserve the input for the next safe
          // point instead of dropping it as a generic pre-start failure.
          if (isActiveWriterConflict(error)) return this.#queueClaimThenUi(intentKey, intent, mapping, message);
          throw error;
        }
        if (resumed.thread.id !== mapping.threadId) throw new Error("App Server resumed a different thread");
        if (!this.#sameActiveMapping(mapping)) return this.#resetAndReject(intentKey, mapping, "unmapped_or_inactive");
        if (resumed.thread.status.type === "active" || this.#activeTurns.has(mapping.threadId)) return this.#queueClaimThenUi(intentKey, intent, mapping, message);
      }

      downloadedAttachments = this.#media === undefined
        ? undefined
        : await this.#media.downloadAttachments(message, attachmentTurnId);

      const stream = await this.#sender.createReplyStream({
        threadId: mapping.threadId,
        chatId: mapping.chatId,
        turnId: `feishu:${message.messageId}`,
        sourceMessageId: message.messageId,
        idempotencyKey: `feishu-reply:${message.messageId}`,
      });
      // Fence again after the last local I/O and before issuing the sole
      // externally-effective operation.
      if (!this.#sameActiveMapping(mapping)) {
        await cleanupDownloaded();
        return this.#resetAndReject(intentKey, mapping, "unmapped_or_inactive");
      }
      const policy = this.#store.findProjectPolicy(mapping.projectKey);
      if (policy === null || typeof mapping.cwd !== "string" || mapping.cwd.length === 0) {
        await cleanupDownloaded();
        return this.#resetAndReject(intentKey, mapping, "unmapped_or_inactive");
      }
      const reserved = { ...intent, phase: "stream_reserved" as const };
      if (!this.#store.updatePendingOutboundIntentAttemptPayload(intentKey, this.#ownerToken, reserved)) {
        this.#stopHeartbeat(intentKey);
        await cleanupDownloaded();
        return { accepted: false, reason: "duplicate" };
      }
      this.#provisionals.set(mapping.threadId, { intentKey, stream, threadId: mapping.threadId, ownerToken: this.#ownerToken, payload: reserved });
      const taskPreference = this.#store.findThreadModelPreference(mapping.threadId);
      let startIssued = false;
      try {
        startIssued = true;
        const started = await this.#codex.startTurn({
          threadId: mapping.threadId,
          clientUserMessageId: reserved.clientUserMessageId,
          input: inputFor(message, downloadedAttachments),
          cwd: mapping.cwd,
          ...(taskPreference === null ? {} : {
            model: taskPreference.model,
            ...(taskPreference.reasoningEffort === null ? {} : { effort: taskPreference.reasoningEffort }),
            ...(taskPreference.serviceTier === null ? {} : { serviceTier: taskPreference.serviceTier }),
          }),
          ...policyFor(policy.accessMode, mapping.cwd),
        });
        if (typeof started.turn.id !== "string" || started.turn.id.length === 0) {
          // The request was already issued. A malformed response cannot prove
          // rejection, so preserve the aliases and force confirmation.
          this.#needsConfirmation(intentKey, mapping, intent);
          retainDownloadedAttachments = true;
          throw new Error("App Server turn/start returned no turn ID");
        }
        const bound = this.#bindProvisional(mapping.threadId, started.turn.id);
        // A delta/completion may have bound and even completed the same
        // provisional association while this RPC response was in flight.
        if (!bound && this.#turnIdFor(intentKey) !== started.turn.id) throw new Error("Lost inbound turn reservation after turn/start");
        await stream.setStopTurnId?.(started.turn.id);
        await this.#drainEarly(mapping.threadId, started.turn.id);
        return { accepted: true, state: "started", threadId: mapping.threadId, turnId: started.turn.id };
      } catch (error) {
        this.#provisionals.delete(mapping.threadId);
        if (!startIssued || isDefiniteStartRejection(error)) {
          this.#store.resetOutboundIntentAttempt(intentKey, this.#ownerToken);
          await cleanupDownloaded();
        } else {
          this.#needsConfirmation(intentKey, mapping, intent);
          retainDownloadedAttachments = true;
        }
        throw error;
      }
    } catch (error) {
      // Read/resume/stream failures are definitely pre-start and release the
      // reservation. The nested start block handles ambiguity itself.
      this.#stopHeartbeat(intentKey);
      this.#store.resetOutboundIntentAttempt(intentKey, this.#ownerToken);
      if (!retainDownloadedAttachments) await cleanupDownloaded();
      throw error;
    }
  }

  async #cleanupDownloaded(turnId: string, attachments: LocalAttachment[] | undefined): Promise<void> {
    if (this.#media !== undefined && attachments !== undefined) await this.#media.cleanupAttachments(turnId);
  }

  #sameActiveMapping(mapping: { threadId: string; chatId: string; projectKey: string; cwd?: string | null }): boolean {
    const current = this.#store.findActiveThreadByChatId(mapping.chatId);
    return current !== null && current.threadId === mapping.threadId && current.chatId === mapping.chatId && current.projectKey === mapping.projectKey && current.cwd === mapping.cwd;
  }

  #resetAndReject(intentKey: string, mapping: { threadId: string; chatId: string; projectKey: string }, reason: "unmapped_or_inactive"): InboundMessageResult {
    this.#stopHeartbeat(intentKey);
    this.#store.resetOutboundIntentAttempt(intentKey, this.#ownerToken);
    this.#notice({ kind: "inbound_rejected", reason, threadId: mapping.threadId, chatId: mapping.chatId });
    return { accepted: false, reason };
  }

  #queueClaim(intentKey: string, intent: TurnIntentPayload, mapping: { threadId: string }, message: InboundFeishuMessage): InboundMessageResult {
    const queued = { ...intent, phase: "queued" as const };
    const completed = this.#store.completeInboundQueueAttempt({
      idempotencyKey: intentKey,
      ownerToken: this.#ownerToken,
      payload: queued,
      input: { threadId: mapping.threadId, messageId: message.messageId, createdAt: message.createdAt, text: intent.continuation, attachments: intent.attachments },
    });
    this.#stopHeartbeat(intentKey);
    return completed ? { accepted: true, state: "queued", threadId: mapping.threadId } : { accepted: false, reason: "duplicate" };
  }

  async #queueClaimThenUi(
    intentKey: string,
    intent: TurnIntentPayload,
    mapping: { threadId: string; chatId: string; projectKey: string; cwd?: string | null },
    message: InboundFeishuMessage,
  ): Promise<InboundMessageResult> {
    const queued = this.#queueClaim(intentKey, intent, mapping, message);
    if (!queued.accepted || this.#uiDelivery === undefined || message.attachments.length !== 0) return queued;
    const policy = this.#store.findProjectPolicy(mapping.projectKey);
    if (policy === null || typeof mapping.cwd !== "string" || mapping.cwd.length === 0) return queued;
    const claimed = this.#store.claimPendingInputForUi({
      threadId: mapping.threadId,
      messageId: message.messageId,
      ownerToken: this.#ownerToken,
      now: this.#now(),
    });
    if (claimed === null) return queued;
    const taskPreference = this.#store.findThreadModelPreference(mapping.threadId);
    const result = await this.#uiDelivery.send({
      threadId: mapping.threadId,
      text: claimed.text,
      cwd: mapping.cwd,
      clientUserMessageId: intent.clientUserMessageId,
      ...(taskPreference === null ? {} : {
        model: taskPreference.model,
        ...(taskPreference.reasoningEffort === null ? {} : { effort: taskPreference.reasoningEffort }),
        ...(taskPreference.serviceTier === null ? {} : { serviceTier: taskPreference.serviceTier }),
      }),
      ...policyFor(policy.accessMode, mapping.cwd),
    });
    if (result.status === "sent" || result.status === "accepted") {
      if (!this.#store.markPendingInputUiIssued(message.messageId, this.#ownerToken, this.#now())) {
        this.#store.markPendingInputUiNeedsConfirmation(message.messageId, this.#ownerToken);
      } else if (result.status === "sent") {
        const binding = this.#store.bindUiInputTurn({
          threadId: mapping.threadId,
          turnId: result.turnId,
          prompt: claimed.text,
          now: this.#now(),
        });
        if (binding === null) {
          this.#store.markPendingInputUiNeedsConfirmation(message.messageId, this.#ownerToken);
        } else {
          this.#onUiTurnBound({ threadId: mapping.threadId, turnId: result.turnId, sourceMessageId: message.messageId });
        }
      }
      return queued;
    }
    if (result.status === "steered" || result.status === "rejected") {
      this.#store.finishPendingInputUiWithoutTurn(message.messageId, this.#ownerToken, this.#now());
      return result.status === "steered"
        ? { accepted: true, state: "steered", threadId: mapping.threadId, turnId: result.turnId }
        : { accepted: false, reason: "control_rejected" };
    }
    if (result.status === "retryable") {
      this.#store.resetPendingInputFromUi(message.messageId, this.#ownerToken);
      this.#scheduleQueuedInputRetry(mapping.threadId);
    }
    else this.#store.markPendingInputUiNeedsConfirmation(message.messageId, this.#ownerToken);
    return queued;
  }

  #bindProvisional(threadId: string, turnId: string): boolean {
    const provisional = this.#provisionals.get(threadId);
    if (provisional === undefined) return false;
    const running = { ...provisional.payload, phase: "running" as const, turnId };
    if (!this.#store.bindInboundTurnAttempt({
      idempotencyKey: provisional.intentKey,
      ownerToken: provisional.ownerToken,
      payload: running,
      turnId,
      originPayload: { intentKey: provisional.intentKey, threadId, messageId: running.messageId },
    })) return false;
    this.#provisionals.delete(threadId);
    this.#stopHeartbeat(provisional.intentKey);
    const active = { intentKey: provisional.intentKey, stream: provisional.stream, threadId };
    this.#activeTurns.set(turnId, active);
    this.#activeTurns.set(threadId, active);
    return true;
  }

  #needsConfirmation(intentKey: string, mapping: { threadId: string; chatId: string; projectKey: string }, intent: TurnIntentPayload): void {
    this.#stopHeartbeat(intentKey);
    if (!this.#store.markOutboundIntentAttemptNeedsConfirmation(intentKey, this.#ownerToken).marked) return;
    this.#store.appendAuditEvent({ kind: "feishu_inbound_needs_confirmation", threadId: mapping.threadId, chatId: mapping.chatId, projectKey: mapping.projectKey, details: { messageId: intent.messageId, phase: "starting" } });
    this.#notice({ kind: "inbound_needs_confirmation", reason: "ambiguous_start", threadId: mapping.threadId, chatId: mapping.chatId });
  }

  #startHeartbeat(intentKey: string): void {
    const timer = setInterval(() => {
      this.#store.renewOutboundIntentAttempt(intentKey, this.#ownerToken, this.#now() + this.#leaseMs);
    }, this.#heartbeatMs);
    timer.unref();
    this.#heartbeats.set(intentKey, timer);
  }

  #stopHeartbeat(intentKey: string): void {
    const timer = this.#heartbeats.get(intentKey);
    if (timer !== undefined) clearInterval(timer);
    this.#heartbeats.delete(intentKey);
  }

  #turnIdFor(intentKey: string): string {
    const payload = this.#store.findOutboundIntent(intentKey);
    const turn = payload === null ? null : turnIntentFrom(payload)?.turnId;
    if (turn === undefined || turn === null) throw new Error("Bridge-owned turn has no persisted turn ID");
    return turn;
  }

  #serialize<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#threadTails.get(threadId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.#threadTails.set(threadId, next);
    void next.finally(() => {
      if (this.#threadTails.get(threadId) === next) this.#threadTails.delete(threadId);
    }).catch(() => undefined);
    return next;
  }
}
