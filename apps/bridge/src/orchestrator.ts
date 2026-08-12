import { basename } from "node:path";

import type { HookEnvelope } from "@codex-feishu/core/contracts";
import { redactForFeishu } from "@codex-feishu/core/redaction";
import type { OutboundIntent, SyncStore } from "@codex-feishu/core/store";
import type { ThreadGroupSummary } from "@codex-feishu/feishu/groups";

export interface DesktopThread {
  id: string;
  cwd: string;
  name: string | null;
  preview: string;
  source: "vscode" | string;
}

export interface DesktopThreadReader {
  readThread(threadId: string): Promise<DesktopThread | { thread: DesktopThread }>;
  listThreads(input: { archived: boolean }): Promise<DesktopThread[] | { data: DesktopThread[] }>;
}

export interface DesktopGroupManager {
  ensureChatForFirstReply(summary: ThreadGroupSummary): Promise<{ chatId: string }>;
  reconcileChatName(summary: ThreadGroupSummary): Promise<unknown>;
}

export interface DesktopReplyStream {
  append(text: string): Promise<void>;
  finish(): Promise<void>;
}

export interface DesktopOutboundSender {
  sendDesktopRequest(input: {
    chatId: string;
    turnId: string;
    text: string;
    idempotencyKey?: string;
  }): Promise<{ messageId: string }>;
  createReplyStream(input: {
    chatId: string;
    turnId: string;
    sourceMessageId: string;
    idempotencyKey?: string;
  }): Promise<DesktopReplyStream>;
  updateStage?(input: { chatId: string; turnId: string; label: string }): Promise<void>;
}

export interface DesktopOutboundOrchestratorOptions {
  store: SyncStore;
  threadReader: DesktopThreadReader | null;
  compatibility: { mode: "full" | "outbound-only" };
  groups: DesktopGroupManager;
  sender: DesktopOutboundSender;
  warn?(message: string): void;
  timers?: Pick<typeof globalThis, "setInterval" | "clearInterval">;
}

interface PromptPayload {
  text: string;
}

interface RequestPayload extends PromptPayload {
  chatId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unrefTimer(timer: unknown): void {
  if (isRecord(timer) && typeof timer.unref === "function") timer.unref();
}

function normalizeThread(value: DesktopThread | { thread: DesktopThread }): DesktopThread {
  return "thread" in value ? value.thread : value;
}

function normalizeThreads(value: DesktopThread[] | { data: DesktopThread[] }): DesktopThread[] {
  return Array.isArray(value) ? value : value.data;
}

function turnKey(event: HookEnvelope): string {
  return event.turnId ?? `session:${event.sessionId}`;
}

function promptIntentKey(event: HookEnvelope): string {
  return `desktop-prompt:${event.sessionId}:${turnKey(event)}`;
}

function requestIntentKey(event: HookEnvelope): string {
  return `desktop-request:${event.sessionId}:${turnKey(event)}`;
}

function replyIntentKey(event: HookEnvelope): string {
  return `desktop-reply:${event.sessionId}:${turnKey(event)}`;
}

function promptFrom(intent: OutboundIntent | null): string | null {
  if (intent === null || !isRecord(intent.payload) || typeof intent.payload.text !== "string") return null;
  return intent.payload.text;
}

function messageIdFrom(intent: OutboundIntent | null): string | null {
  if (intent === null || !isRecord(intent.result) || typeof intent.result.messageId !== "string") return null;
  return intent.result.messageId;
}

function stageLabel(toolName: string | null | undefined): string {
  const normalized = (toolName ?? "").toLowerCase();
  if (/read|view|open|cat/u.test(normalized)) return "正在读取";
  if (/write|edit|patch|apply/u.test(normalized)) return "正在编辑";
  if (/exec|command|shell|terminal/u.test(normalized)) return "正在执行";
  if (/search|find|rg|grep/u.test(normalized)) return "正在搜索";
  if (/web|browser/u.test(normalized)) return "正在查询";
  return "正在处理";
}

function isRestrictedTranscript(value: string): boolean {
  const lines = value.split(/\r?\n/u);
  const logLines = lines.filter((line) => /^(?:\[[^\]]+\]\s*)?(?:debug|info|warn(?:ing)?|error)\b/iu.test(line));
  return (
    /^diff --git /mu.test(value) ||
    (/^@@ /mu.test(value) && /^(?:\+\+\+|---) /mu.test(value)) ||
    /^<system(?:\s|>)/imu.test(value) ||
    /^You are (?:Codex|ChatGPT)\b/imu.test(value) ||
    /^<(?:analysis|reasoning)(?:\s|>)/imu.test(value) ||
    (lines.length > 24 && logLines.length >= 4)
  );
}

function safeOutboundText(value: string): string {
  const redacted = redactForFeishu(value);
  return isRestrictedTranscript(redacted) ? "详细内容仅保留在本机 Codex 任务中。" : redacted;
}

function threadSummary(thread: DesktopThread, archived: boolean): ThreadGroupSummary {
  const project = basename(thread.cwd) || "Codex";
  const title = thread.name?.trim() || thread.preview.trim() || "Codex 任务";
  return {
    threadId: thread.id,
    projectKey: thread.cwd,
    project,
    thread: redactForFeishu(title),
    archived,
  };
}

/** Mirrors desktop-origin Codex hooks only; it never starts or steers a Codex turn. */
export class DesktopOutboundOrchestrator {
  readonly #store: SyncStore;
  readonly #threadReader: DesktopThreadReader | null;
  readonly #compatibility: DesktopOutboundOrchestratorOptions["compatibility"];
  readonly #groups: DesktopGroupManager;
  readonly #sender: DesktopOutboundSender;
  readonly #warn: (message: string) => void;
  readonly #timers: Required<DesktopOutboundOrchestratorOptions>["timers"];
  readonly #stops = new Map<string, Promise<string | null>>();
  #reconciliationTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: DesktopOutboundOrchestratorOptions) {
    this.#store = options.store;
    this.#threadReader = options.threadReader;
    this.#compatibility = options.compatibility;
    this.#groups = options.groups;
    this.#sender = options.sender;
    this.#warn = options.warn ?? ((message) => console.warn(message));
    this.#timers = options.timers ?? { setInterval, clearInterval };
  }

  async onHook(event: HookEnvelope): Promise<{ continuationPrompt: string | null }> {
    switch (event.event) {
      case "UserPromptSubmit":
        await this.#recordPrompt(event);
        await this.#sendPromptIfMapped(event);
        return { continuationPrompt: null };
      case "PostToolUse":
        await this.#updateStage(event);
        return { continuationPrompt: null };
      case "Stop":
        return { continuationPrompt: await this.#stop(event) };
      case "SessionEnd":
        void this.reconcileMappedThreads();
        return { continuationPrompt: null };
      case "SessionStart":
        return { continuationPrompt: null };
    }
  }

  start(): void {
    void this.reconcileMappedThreads();
    if (this.#reconciliationTimer !== undefined) return;
    this.#reconciliationTimer = this.#timers.setInterval(() => {
      void this.reconcileMappedThreads();
    }, 60_000);
    unrefTimer(this.#reconciliationTimer);
  }

  close(): void {
    if (this.#reconciliationTimer === undefined) return;
    this.#timers.clearInterval(this.#reconciliationTimer);
    this.#reconciliationTimer = undefined;
  }

  async reconcileMappedThreads(): Promise<void> {
    if (this.#compatibility.mode !== "full" || this.#threadReader === null) return;
    try {
      for (const archived of [false, true]) {
        const listed = normalizeThreads(await this.#threadReader.listThreads({ archived }));
        for (const thread of listed) {
          if (thread.source !== "vscode" || this.#store.findThreadChatMapping(thread.id) === null) continue;
          await this.#groups.reconcileChatName(threadSummary(thread, archived));
        }
      }
    } catch (error) {
      this.#warn(`Codex desktop thread reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  async #recordPrompt(event: HookEnvelope): Promise<void> {
    if (event.turnId === null || event.prompt === null || event.prompt.trim().length === 0) return;
    const text = safeOutboundText(event.prompt);
    const intent = this.#store.recordOutboundIntent({
      idempotencyKey: promptIntentKey(event),
      kind: "desktop-prompt",
      payload: { text } satisfies PromptPayload,
    });
    if (intent.state !== "completed") this.#store.completeOutboundIntent(intent.idempotencyKey);
  }

  async #sendPromptIfMapped(event: HookEnvelope): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(event.sessionId);
    if (mapping?.state !== "active") return;
    await this.#sendDeferredRequest(event, mapping.chatId);
  }

  async #sendDeferredRequest(event: HookEnvelope, chatId: string): Promise<string | null> {
    const prompt = promptFrom(this.#store.findOutboundIntent(promptIntentKey(event)));
    if (prompt === null) return null;
    const key = requestIntentKey(event);
    const intent = this.#store.recordOutboundIntent({
      idempotencyKey: key,
      kind: "desktop-request",
      payload: { chatId, text: prompt } satisfies RequestPayload,
    });
    const completedMessageId = messageIdFrom(intent);
    if (completedMessageId !== null) return completedMessageId;
    const sent = await this.#sender.sendDesktopRequest({
      chatId,
      turnId: turnKey(event),
      text: safeOutboundText(prompt),
      idempotencyKey: key,
    });
    if (sent.messageId.length === 0) throw new Error("Desktop request sender returned no message ID");
    this.#store.completeOutboundIntent(key, { messageId: sent.messageId });
    return sent.messageId;
  }

  async #updateStage(event: HookEnvelope): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(event.sessionId);
    if (mapping?.state !== "active" || this.#sender.updateStage === undefined) return;
    await this.#sender.updateStage({ chatId: mapping.chatId, turnId: turnKey(event), label: stageLabel(event.toolName) });
  }

  #stop(event: HookEnvelope): Promise<string | null> {
    const key = `${event.sessionId}:${turnKey(event)}`;
    const existing = this.#stops.get(key);
    if (existing !== undefined) return existing;
    const stop = this.#completeStop(event).finally(() => undefined);
    this.#stops.set(key, stop);
    return stop;
  }

  async #completeStop(event: HookEnvelope): Promise<string | null> {
    let chatId = this.#store.findThreadChatMapping(event.sessionId)?.state === "active"
      ? this.#store.findThreadChatMapping(event.sessionId)?.chatId ?? null
      : null;

    if (chatId === null && this.#compatibility.mode === "full" && this.#threadReader !== null) {
      const thread = normalizeThread(await this.#threadReader.readThread(event.sessionId));
      chatId = (await this.#groups.ensureChatForFirstReply(threadSummary(thread, false))).chatId;
    }

    if (chatId === null) {
      const message = "Codex App Server is outbound-only; cannot create a Feishu group for an unmapped desktop Stop hook.";
      this.#warn(message);
      this.#store.appendAuditEvent({
        kind: "desktop_outbound_unmapped_stop",
        threadId: event.sessionId,
        details: { mode: this.#compatibility.mode, reason: "missing_thread_mapping" },
      });
      return this.#claimSafePoint(event);
    }

    const sourceMessageId = await this.#sendDeferredRequest(event, chatId);
    if (sourceMessageId !== null && event.lastAssistantMessage !== null) {
      const key = replyIntentKey(event);
      const intent = this.#store.recordOutboundIntent({
        idempotencyKey: key,
        kind: "desktop-reply",
        payload: { chatId, sourceMessageId },
      });
      if (intent.state !== "completed") {
        const stream = await this.#sender.createReplyStream({
          chatId,
          turnId: turnKey(event),
          sourceMessageId,
          idempotencyKey: key,
        });
        await stream.append(safeOutboundText(event.lastAssistantMessage));
        await stream.finish();
        this.#store.completeOutboundIntent(key);
      }
    }
    return this.#claimSafePoint(event);
  }

  #claimSafePoint(event: HookEnvelope): string | null {
    if (event.stopHookActive) return null;
    return this.#store.claimNextInput(event.sessionId)?.text ?? null;
  }
}
