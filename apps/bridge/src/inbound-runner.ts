import type { InboundFeishuAttachment, InboundFeishuMessage } from "@codex-feishu/core/contracts";
import type { AccessMode } from "@codex-feishu/core/contracts";
import type { OutboundIntent, SyncStore } from "@codex-feishu/core/store";

import type { DesktopOutboundSender, DesktopReplyStream } from "./orchestrator.js";

type ThreadStatus = { type: "idle" | "active" | string };

export interface InboundCodexFacade {
  readThread(threadId: string): Promise<{ thread: { id: string; cwd: string; status: ThreadStatus } }>;
  resumeThread(input: { threadId: string }): Promise<{ thread: { id: string; cwd: string; status: ThreadStatus } }>;
  startTurn(input: {
    threadId: string;
    clientUserMessageId: string;
    input: Array<{ type: "text"; text: string; text_elements: [] }>;
    cwd: string;
    approvalPolicy: "untrusted" | "on-request";
    sandboxPolicy:
      | { type: "readOnly"; networkAccess: boolean }
      | { type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean }
      | { type: "dangerFullAccess" };
  }): Promise<{ turn: { id: string; status?: string } }>;
  interruptTurn(threadId: string, turnId: string): Promise<unknown>;
}

type InboundStore = Pick<
  SyncStore,
  | "claimInboundMessage"
  | "completeOutboundIntent"
  | "enqueueInput"
  | "findActiveThreadByChatId"
  | "findOutboundIntent"
  | "findPendingOutboundIntents"
  | "findProjectPolicy"
  | "markOutboundIntentNeedsConfirmation"
  | "recordOutboundIntent"
  | "updatePendingOutboundIntentPayload"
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
  notice?(notice: InboundRunnerNotice): void;
}

export type InboundMessageResult =
  | { accepted: true; state: "started" | "queued"; threadId: string; turnId?: string }
  | { accepted: false; reason: "duplicate" | "outbound_only" | "unmapped_or_inactive" | "needs_confirmation" };

export type StopResult =
  | { interrupted: true; turnId: string }
  | { interrupted: false; reason: "not_bridge_owned" };

interface TurnIntentPayload {
  phase: "starting" | "running";
  messageId: string;
  threadId: string;
  chatId: string;
  projectKey: string;
  text: string;
  attachments: InboundFeishuAttachment[];
  turnId?: string;
}

interface ActiveFeishuTurn {
  intentKey: string;
  stream: DesktopReplyStream;
  threadId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function turnIntentFrom(intent: OutboundIntent): TurnIntentPayload | null {
  if (intent.kind !== "feishu-turn" || !isRecord(intent.payload)) return null;
  const payload = intent.payload;
  if (
    (payload.phase !== "starting" && payload.phase !== "running") ||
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
    ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
  };
}

function textInput(text: string): { type: "text"; text: string; text_elements: [] } {
  return { type: "text", text, text_elements: [] };
}

function attachmentDescriptor(attachment: InboundFeishuAttachment): string {
  const parts = [attachment.name];
  if (attachment.mimeType !== null) parts.push(attachment.mimeType);
  if (attachment.sizeBytes !== null) parts.push(`${attachment.sizeBytes} bytes`);
  return `附件（尚未下载）：${parts.join(" · ")}`;
}

function inputFor(message: InboundFeishuMessage): Array<{ type: "text"; text: string; text_elements: [] }> {
  const input = [textInput(message.text)];
  for (const attachment of message.attachments) input.push(textInput(attachmentDescriptor(attachment)));
  return input;
}

function policyFor(accessMode: AccessMode, cwd: string): Pick<Parameters<InboundCodexFacade["startTurn"]>[0], "approvalPolicy" | "sandboxPolicy"> {
  switch (accessMode) {
    case "read-only":
      return { approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly", networkAccess: false } };
    case "full-access":
      return { approvalPolicy: "on-request", sandboxPolicy: { type: "dangerFullAccess" } };
    case "workspace-write":
      return {
        approvalPolicy: "on-request",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
  }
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
  readonly #notice: (notice: InboundRunnerNotice) => void;
  readonly #threadTails = new Map<string, Promise<unknown>>();
  readonly #activeTurns = new Map<string, ActiveFeishuTurn>();

  constructor(options: InboundRunnerOptions) {
    this.#store = options.store;
    this.#codex = options.codex;
    this.#compatibility = options.compatibility;
    this.#sender = options.sender;
    this.#notice = options.notice ?? (() => undefined);
    this.recover();
  }

  recover(): { needsConfirmation: number } {
    let needsConfirmation = 0;
    for (const intent of this.#store.findPendingOutboundIntents("feishu-turn")) {
      const payload = turnIntentFrom(intent);
      const lifecyclePayload = isRecord(intent.payload) ? intent.payload : null;
      if (lifecyclePayload?.phase !== "starting" && lifecyclePayload?.phase !== "running") continue;
      this.#store.markOutboundIntentNeedsConfirmation(intent.idempotencyKey);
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

  async onMessage(message: InboundFeishuMessage): Promise<InboundMessageResult> {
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
    const knownTurn = this.#store.findOutboundIntent(`feishu-turn:${message.messageId}`);
    if (knownTurn?.state === "needs_confirmation") return { accepted: false, reason: "needs_confirmation" };
    if (knownTurn !== null) return { accepted: false, reason: "duplicate" };
    if (!this.#store.claimInboundMessage({ eventId: message.eventId, messageId: message.messageId })) {
      return { accepted: false, reason: "duplicate" };
    }
    return this.#serialize(mapping.threadId, async () => this.#route(message));
  }

  async stop(threadId: string): Promise<StopResult> {
    const active = this.#activeTurns.get(threadId);
    if (active === undefined) return { interrupted: false, reason: "not_bridge_owned" };
    await this.#codex.interruptTurn(threadId, this.#turnIdFor(active.intentKey));
    return { interrupted: true, turnId: this.#turnIdFor(active.intentKey) };
  }

  async onNotification(notification: unknown): Promise<void> {
    if (!isRecord(notification) || !isRecord(notification.params) || typeof notification.method !== "string") return;
    const params = notification.params;
    if (notification.method === "item/agentMessage/delta") {
      if (typeof params.turnId !== "string" || typeof params.delta !== "string") return;
      await this.#activeTurns.get(params.turnId)?.stream.append(params.delta);
      return;
    }
    if (notification.method !== "turn/completed" || !isRecord(params.turn) || typeof params.turn.id !== "string") return;
    const origin = this.#store.findOutboundIntent(`feishu-origin:${params.turn.id}`);
    if (origin === null || origin.kind !== "feishu-origin" || !isRecord(origin.payload) || typeof origin.payload.intentKey !== "string") return;
    const active = this.#activeTurns.get(params.turn.id);
    if (active !== undefined) {
      await active.stream.finish();
      this.#activeTurns.delete(params.turn.id);
      this.#activeTurns.delete(active.threadId);
    }
    this.#store.completeOutboundIntent(origin.payload.intentKey, { terminal: "turn/completed", turnId: params.turn.id });
  }

  async #route(message: InboundFeishuMessage): Promise<InboundMessageResult> {
    const mapping = this.#store.findActiveThreadByChatId(message.chatId);
    if (mapping === null) {
      this.#notice({ kind: "inbound_rejected", reason: "unmapped_or_inactive", chatId: message.chatId });
      return { accepted: false, reason: "unmapped_or_inactive" };
    }
    const observed = await this.#codex.readThread(mapping.threadId);
    if (observed.thread.id !== mapping.threadId) throw new Error("App Server returned a different thread");
    if (observed.thread.status.type === "active" || this.#activeTurns.has(mapping.threadId)) {
      this.#store.enqueueInput({
        threadId: mapping.threadId,
        messageId: message.messageId,
        createdAt: message.createdAt,
        text: message.text,
        attachments: message.attachments,
      });
      return { accepted: true, state: "queued", threadId: mapping.threadId };
    }

    const intentKey = `feishu-turn:${message.messageId}`;
    const intent: TurnIntentPayload = {
      phase: "starting",
      messageId: message.messageId,
      threadId: mapping.threadId,
      chatId: mapping.chatId,
      projectKey: mapping.projectKey,
      text: message.text,
      attachments: message.attachments,
    };
    const existing = this.#store.recordOutboundIntent({ idempotencyKey: intentKey, kind: "feishu-turn", payload: intent });
    if (existing.state === "needs_confirmation") return { accepted: false, reason: "needs_confirmation" };
    if (existing.state === "completed") return { accepted: false, reason: "duplicate" };

    try {
      // The durable starting intent is now visible before this control-plane
      // operation, so a crash can only require confirmation, never replay it.
      const resumed = await this.#codex.resumeThread({ threadId: mapping.threadId });
      if (resumed.thread.id !== mapping.threadId) throw new Error("App Server resumed a different thread");
      const stream = await this.#sender.createReplyStream({
        chatId: mapping.chatId,
        turnId: `feishu:${message.messageId}`,
        sourceMessageId: message.messageId,
        idempotencyKey: `feishu-reply:${message.messageId}`,
      });
      const policy = policyFor(this.#store.findProjectPolicy(mapping.projectKey)?.accessMode ?? "workspace-write", resumed.thread.cwd);
      const started = await this.#codex.startTurn({
        threadId: mapping.threadId,
        clientUserMessageId: `feishu:${message.messageId}`,
        input: inputFor(message),
        cwd: resumed.thread.cwd,
        ...policy,
      });
      if (typeof started.turn.id !== "string" || started.turn.id.length === 0) throw new Error("App Server turn/start returned no turn ID");
      const running = { ...intent, phase: "running" as const, turnId: started.turn.id };
      this.#store.updatePendingOutboundIntentPayload(intentKey, running);
      this.#store.recordOutboundIntent({
        idempotencyKey: `feishu-origin:${started.turn.id}`,
        kind: "feishu-origin",
        payload: { intentKey, threadId: mapping.threadId, messageId: message.messageId },
      });
      this.#store.completeOutboundIntent(`feishu-origin:${started.turn.id}`);
      this.#activeTurns.set(started.turn.id, { intentKey, stream, threadId: mapping.threadId });
      this.#activeTurns.set(mapping.threadId, { intentKey, stream, threadId: mapping.threadId });
      return { accepted: true, state: "started", threadId: mapping.threadId, turnId: started.turn.id };
    } catch (error) {
      this.#store.markOutboundIntentNeedsConfirmation(intentKey);
      this.#store.appendAuditEvent({
        kind: "feishu_inbound_needs_confirmation",
        threadId: mapping.threadId,
        chatId: mapping.chatId,
        projectKey: mapping.projectKey,
        details: { messageId: message.messageId, phase: "starting" },
      });
      this.#notice({ kind: "inbound_needs_confirmation", reason: "ambiguous_start", threadId: mapping.threadId, chatId: mapping.chatId });
      throw error;
    }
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
