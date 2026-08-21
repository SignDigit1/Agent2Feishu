import { basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import type { HookEnvelope } from "@codex-feishu/core/contracts";
import { redactForFeishu, redactSecretsForFeishu } from "@codex-feishu/core/redaction";
import type { OutboundIntent, SyncStore } from "@codex-feishu/core/store";
import type { ThreadGroupSummary } from "@codex-feishu/feishu/groups";

export interface DesktopThread {
  id: string;
  cwd: string;
  name: string | null;
  preview: string;
  source: "vscode" | string;
  gitInfo?: { sha: string | null; branch: string | null; originUrl: string | null } | null;
  updatedAt?: number;
  turns?: DesktopTurn[];
}

export interface DesktopTurn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  startedAt?: number | null;
  completedAt: number | null;
  items: Array<
    | {
        type: "agentMessage";
        text: string;
        phase: "commentary" | "final_answer" | null;
      }
    | {
        type: "userMessage";
        clientId?: string | null;
        content: Array<{ type: "text"; text: string }>;
      }
  >;
}

export interface DesktopThreadReader {
  readThread(threadId: string, includeTurns?: boolean): Promise<DesktopThread | { thread: DesktopThread }>;
  listThreads(input: {
    archived: boolean;
    cursor?: string | null;
    limit?: number;
    sortKey?: "updated_at";
    sortDirection?: "desc";
    sourceKinds?: string[];
    useStateDbOnly?: boolean;
  }): Promise<DesktopThread[] | { data: DesktopThread[]; nextCursor?: string | null }>;
}

export interface DesktopGroupManager {
  ensureChatForFirstReply(summary: ThreadGroupSummary): Promise<{ chatId: string }>;
  reconcileChatName(summary: ThreadGroupSummary): Promise<unknown>;
}

export interface DesktopReplyStream {
  append(text: string): Promise<void>;
  finish(): Promise<void>;
  setStopTurnId?(turnId: string): Promise<void>;
  terminate?(state: "failed" | "interrupted", body: string): Promise<void>;
}

export interface DesktopOutboundSender {
  sendDesktopRequest(input: {
    chatId: string;
    turnId: string;
    text: string;
    idempotencyKey: string;
  }): Promise<{ messageId: string }>;
  createReplyStream(input: {
    chatId: string;
    turnId: string;
    sourceMessageId: string | null;
    idempotencyKey: string;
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
  now?(): number;
}

interface PromptPayload {
  text: string;
}

interface RequestPayload extends PromptPayload {
  chatId: string;
}

interface UiOriginPayload {
  intentKey: string;
  threadId: string;
  messageId: string;
  delivery: "ui";
}

const INTERRUPTED_CARD_RECOVERY_WINDOW_MS = 15 * 60 * 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unrefTimer(timer: unknown): void {
  if (isRecord(timer) && typeof timer.unref === "function") timer.unref();
}

function normalizeThread(value: DesktopThread | { thread: DesktopThread }): DesktopThread {
  return "thread" in value ? value.thread : value;
}

function normalizeThreads(value: DesktopThread[] | { data: DesktopThread[]; nextCursor?: string | null }): {
  threads: DesktopThread[];
  nextCursor: string | null;
} {
  return Array.isArray(value) ? { threads: value, nextCursor: null } : { threads: value.data, nextCursor: value.nextCursor ?? null };
}

function turnKey(event: HookEnvelope): string {
  if (event.turnId !== null) return event.turnId;
  if (event.hookId != null) return `hook:${event.hookId}`;
  if (event.hookTimestamp != null) {
    return `hook:${createHash("sha256").update(JSON.stringify([event.sessionId, event.hookTimestamp, event.lastAssistantMessage])).digest("hex")}`;
  }
  return `unstable:${event.sessionId}`;
}

function hasStableSourceIdentity(event: HookEnvelope): boolean {
  return event.turnId !== null || event.hookId != null || event.hookTimestamp != null;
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

function processingIntentKey(event: HookEnvelope): string {
  return `desktop-processing:${event.sessionId}:${turnKey(event)}`;
}

function stageIntentKey(event: HookEnvelope): string {
  return `desktop-stage:${turnKey(event)}`;
}

function promptFrom(intent: OutboundIntent | null): string | null {
  if (intent === null || !isRecord(intent.payload) || typeof intent.payload.text !== "string") return null;
  return intent.payload.text;
}

function messageIdFrom(intent: OutboundIntent | null): string | null {
  if (intent === null || !isRecord(intent.result) || typeof intent.result.messageId !== "string") return null;
  return intent.result.messageId;
}

function uiOriginFrom(intent: OutboundIntent | null): UiOriginPayload | null {
  if (intent === null || intent.kind !== "feishu-origin" || !isRecord(intent.payload)) return null;
  const { intentKey, threadId, messageId, delivery } = intent.payload;
  return typeof intentKey === "string" && typeof threadId === "string" && typeof messageId === "string" && delivery === "ui"
    ? { intentKey, threadId, messageId, delivery }
    : null;
}

function textPromptFromItems(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  const text = items.flatMap((item) => {
    if (!isRecord(item) || item.type !== "userMessage" || !Array.isArray(item.content)) return [];
    if (typeof item.clientId === "string" && item.clientId.startsWith("feishu:")) return [];
    return item.content.flatMap((content) =>
      isRecord(content) && content.type === "text" && typeof content.text === "string" && content.text.trim().length > 0
        ? [content.text]
        : [],
    );
  }).join("\n");
  return text.trim().length === 0 ? null : text;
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
  const timestampedLogLines = lines.filter((line) => /^(?:\[[^\]]+\]\s*)?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?\s+(?:debug|info|warn(?:ing)?|error|trace)\b/iu.test(line));
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  const structuredLogLines = nonEmptyLines.filter((line) => /^\s*(?:\[(?:debug|info|warn(?:ing)?|error|trace)\]|(?:debug|info|warn(?:ing)?|error|trace)\b)/iu.test(line));
  const denseUntimestampedLog = nonEmptyLines.length >= 8 && structuredLogLines.length / nonEmptyLines.length >= 0.75;
  return (
    /^diff --git /mu.test(value) ||
    (/^@@ /mu.test(value) && /^(?:\+\+\+|---) /mu.test(value)) ||
    /^<system(?:\s|>)/imu.test(value) ||
    /^You are (?:Codex|ChatGPT|an AI assistant)\b/imu.test(value) ||
    /^(?:<(?:analysis|reasoning)(?:\s|>)|(?:analysis|reasoning)\s*:)/imu.test(value) ||
    timestampedLogLines.length >= 1 ||
    denseUntimestampedLog
  );
}

function safeOutboundText(value: string): string {
  const redacted = redactForFeishu(value);
  return isRestrictedTranscript(redacted) ? "详细内容仅保留在本机 Codex 任务中。" : redacted;
}

function safeDesktopPromptText(value: string): string {
  return safeOutboundText(value).replace(/(?:\r\n|[\r\n])+$/gu, "");
}

function terminalFailureBody(state: "failed" | "interrupted", error: unknown): string {
  if (state === "interrupted") return "任务已中断。";
  const details: string[] = [];
  if (isRecord(error)) {
    if (typeof error.message === "string" && error.message.trim().length > 0) details.push(error.message.trim());
    if (typeof error.additionalDetails === "string" && error.additionalDetails.trim().length > 0) {
      details.push(error.additionalDetails.trim());
    }
    if (error.codexErrorInfo !== null && error.codexErrorInfo !== undefined) {
      const info = typeof error.codexErrorInfo === "string" ? error.codexErrorInfo : JSON.stringify(error.codexErrorInfo);
      details.push(`错误类型：${info}`);
    }
  } else if (typeof error === "string" && error.trim().length > 0) {
    details.push(error.trim());
  }
  return redactSecretsForFeishu(details.length === 0 ? "执行失败。" : details.join("\n\n"));
}

function threadSummary(thread: DesktopThread, archived: boolean): ThreadGroupSummary {
  const project = thread.gitInfo === null || thread.gitInfo === undefined ? null : basename(thread.cwd) || null;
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
  readonly #now: () => number;
  readonly #observerStartedAt: number;
  readonly #outbound = new Map<string, Promise<unknown>>();
  readonly #observedTaskUpdates = new Map<string, number>();
  readonly #observedTaskTurns = new Set<string>();
  readonly #uiProcessingTurns = new Set<string>();
  readonly #desktopProcessingTurns = new Set<string>();
  readonly #ownerToken = randomUUID();
  #reconciliationTimer: ReturnType<typeof setInterval> | undefined;
  #existingTaskTimer: ReturnType<typeof setInterval> | undefined;
  readonly #reconciliations = new Set<Promise<void>>();
  readonly #hooks = new Set<Promise<{ continuationPrompt: string | null }>>();

  constructor(options: DesktopOutboundOrchestratorOptions) {
    this.#store = options.store;
    this.#threadReader = options.threadReader;
    this.#compatibility = options.compatibility;
    this.#groups = options.groups;
    this.#sender = options.sender;
    this.#warn = options.warn ?? ((message) => console.warn(message));
    this.#timers = options.timers ?? { setInterval, clearInterval };
    this.#now = options.now ?? Date.now;
    this.#observerStartedAt = Math.floor(this.#now() / 1_000);
  }

  onHook(event: HookEnvelope): Promise<{ continuationPrompt: string | null }> {
    const hook = this.#handleHook(event);
    this.#hooks.add(hook);
    void hook.finally(() => this.#hooks.delete(hook)).catch(() => undefined);
    return hook;
  }

  async onNotification(notification: unknown): Promise<void> {
    if (!isRecord(notification) || !isRecord(notification.params)) return;
    const { threadId, turn } = notification.params;
    if (typeof threadId !== "string" || !isRecord(turn) || typeof turn.id !== "string") return;
    if (notification.method === "turn/completed") {
      if (turn.status === "failed" || turn.status === "interrupted") {
        await this.#completeTerminalFailure(threadId, turn.id, turn.status, turn.error);
      }
      return;
    }
    if (notification.method !== "turn/started") return;
    const prompt = textPromptFromItems(turn.items);
    if (prompt === null) return;
    this.#store.bindUiInputTurn({ threadId, turnId: turn.id, prompt });
    const uiOrigin = uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turn.id}`));
    if (uiOrigin !== null) {
      await this.#startUiProcessing(threadId, turn.id, uiOrigin.messageId);
      return;
    }
    const mapping = this.#store.findThreadChatMapping(threadId);
    await this.#observeDesktopPrompt({
      sessionId: threadId,
      turnId: turn.id,
      cwd: mapping?.cwd ?? mapping?.projectKey ?? "",
      prompt,
    });
  }

  async #completeTerminalFailure(
    threadId: string,
    turnId: string,
    state: "failed" | "interrupted",
    error: unknown,
  ): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping?.state !== "active") return;
    const processingKey = `desktop-processing:${threadId}:${turnId}`;
    await (this.#outbound.get(processingKey) ?? Promise.resolve()).catch(() => undefined);
    const origin = uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turnId}`));
    const sourceMessageId = origin?.messageId ?? messageIdFrom(this.#store.findOutboundIntent(`desktop-request:${threadId}:${turnId}`));
    const terminalKey = `desktop-terminal:${threadId}:${turnId}:${state}`;
    await this.#runOutbound(terminalKey, "desktop-terminal", { chatId: mapping.chatId, state }, async () => {
      const stream = await this.#sender.createReplyStream({
        chatId: mapping.chatId,
        turnId,
        sourceMessageId,
        idempotencyKey: `desktop-reply:${threadId}:${turnId}`,
      });
      if (stream.terminate === undefined) throw new Error("Desktop reply stream cannot render terminal failures");
      await stream.terminate(state, terminalFailureBody(state, error));
      return {};
    });
  }

  async #handleHook(event: HookEnvelope): Promise<{ continuationPrompt: string | null }> {
    if (event.turnId !== null && event.prompt !== null) {
      this.#store.bindUiInputTurn({ threadId: event.sessionId, turnId: event.turnId, prompt: event.prompt });
    }
    // The App Server stream already owns Feishu-origin turns. Hooks still
    // reach IPC so its Stop safe-point transaction can release one queued
    // continuation, but they must not render a duplicate prompt/reply.
    const origin = event.turnId === null ? null : this.#store.findOutboundIntent(`feishu-origin:${event.turnId}`);
    const uiOrigin = uiOriginFrom(origin);
    if (uiOrigin !== null) {
      this.#observedTaskTurns.add(`${event.sessionId}:${event.turnId}`);
      if (event.event === "UserPromptSubmit") await this.#startUiProcessing(event.sessionId, event.turnId!, uiOrigin.messageId);
      if (event.event === "PostToolUse") await this.#updateStage(event);
      if (event.event === "Stop") await this.#completeUiStop(event, uiOrigin.messageId);
      return { continuationPrompt: null };
    }
    if (origin !== null) {
      this.#observedTaskTurns.add(`${event.sessionId}:${event.turnId}`);
      return { continuationPrompt: null };
    }
    switch (event.event) {
      case "UserPromptSubmit":
        await this.#recordPrompt(event);
        await this.#sendPromptIfMapped(event);
        return { continuationPrompt: null };
      case "PostToolUse":
        await this.#updateStage(event);
        return { continuationPrompt: null };
      case "Stop":
        await this.#completeStop(event);
        if (event.turnId !== null) this.#observedTaskTurns.add(`${event.sessionId}:${event.turnId}`);
        return { continuationPrompt: null };
      case "SessionEnd":
        this.#scheduleReconciliation();
        return { continuationPrompt: null };
      case "SessionStart":
        return { continuationPrompt: null };
    }
  }

  start(): void {
    this.#scheduleReconciliation();
    this.#scheduleExistingTaskReplyReconciliation();
    if (this.#reconciliationTimer !== undefined) return;
    this.#reconciliationTimer = this.#timers.setInterval(() => {
      this.#scheduleReconciliation();
    }, 60_000);
    unrefTimer(this.#reconciliationTimer);
    this.#existingTaskTimer = this.#timers.setInterval(() => {
      this.#scheduleExistingTaskReplyReconciliation();
    }, 5_000);
    unrefTimer(this.#existingTaskTimer);
  }

  async close(): Promise<void> {
    if (this.#reconciliationTimer !== undefined) {
      this.#timers.clearInterval(this.#reconciliationTimer);
      this.#reconciliationTimer = undefined;
    }
    if (this.#existingTaskTimer !== undefined) {
      this.#timers.clearInterval(this.#existingTaskTimer);
      this.#existingTaskTimer = undefined;
    }
    await Promise.all([...this.#hooks, ...this.#reconciliations]);
  }

  scheduleUiProcessing(input: { threadId: string; turnId: string; sourceMessageId: string }): void {
    const processing = this.#startUiProcessing(input.threadId, input.turnId, input.sourceMessageId).catch((error) => {
      this.#warn(`Codex UI processing state failed: ${error instanceof Error ? error.message : "unknown error"}`);
    });
    this.#reconciliations.add(processing);
    void processing.finally(() => this.#reconciliations.delete(processing));
  }

  #scheduleReconciliation(): void {
    const reconciliation = this.reconcileMappedThreads().catch((error) => {
      this.#warn(`Codex desktop thread reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    });
    this.#reconciliations.add(reconciliation);
    void reconciliation.finally(() => this.#reconciliations.delete(reconciliation));
  }

  #scheduleExistingTaskReplyReconciliation(): void {
    const reconciliation = this.reconcileExistingTaskReplies().catch((error) => {
      this.#warn(`Codex existing task reply reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    });
    this.#reconciliations.add(reconciliation);
    void reconciliation.finally(() => this.#reconciliations.delete(reconciliation));
  }

  async reconcileExistingTaskReplies(): Promise<void> {
    if (this.#compatibility.mode !== "full" || this.#threadReader === null) return;
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < 100; page += 1) {
      const listed = normalizeThreads(await this.#threadReader.listThreads({
        archived: false,
        cursor,
        limit: 100,
        sortKey: "updated_at",
        sortDirection: "desc",
        sourceKinds: ["vscode"],
        useStateDbOnly: true,
      }));
      for (const listedThread of listed.threads) {
        const updatedAt = listedThread.updatedAt ?? 0;
        const hasIncompleteReply = this.#store.hasIncompleteDesktopReply(listedThread.id);
        if (
          listedThread.source !== "vscode" ||
          (updatedAt < this.#observerStartedAt && !hasIncompleteReply) ||
          (this.#observedTaskUpdates.get(listedThread.id) ?? -1) >= updatedAt
        ) continue;
        try {
          const thread = normalizeThread(await this.#threadReader.readThread(listedThread.id, true));
          await this.#syncObservedThreadReplies(thread);
          if (!(thread.turns ?? []).some((turn) => turn.status === "inProgress")) {
            this.#observedTaskUpdates.set(listedThread.id, updatedAt);
          }
        } catch (error) {
          this.#warn(`Codex existing task ${listedThread.id} reply read failed: ${error instanceof Error ? error.message : "unknown error"}`);
        }
      }
      if (listed.nextCursor === null || seen.has(listed.nextCursor)) return;
      seen.add(listed.nextCursor);
      cursor = listed.nextCursor;
    }
    this.#warn("Codex existing task reply reconciliation stopped after 100 pages.");
  }

  async #syncObservedThreadReplies(thread: DesktopThread): Promise<void> {
    for (const turn of thread.turns ?? []) {
      if (turn.status !== "interrupted") continue;
      const processing = this.#store.findOutboundIntent(`desktop-processing:${thread.id}:${turn.id}`);
      const terminal = this.#store.findOutboundIntent(`desktop-terminal:${thread.id}:${turn.id}:interrupted`);
      if (
        processing?.state !== "completed" ||
        processing.createdAt < this.#now() - INTERRUPTED_CARD_RECOVERY_WINDOW_MS ||
        terminal?.state === "completed"
      ) continue;
      try {
        await this.#completeTerminalFailure(thread.id, turn.id, "interrupted", null);
      } catch (error) {
        this.#warn(
          `Codex existing task ${thread.id} turn ${turn.id} interrupted card recovery failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
    }

    for (const turn of thread.turns ?? []) {
      if (turn.status !== "inProgress") continue;
      const origin = uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turn.id}`));
      if (origin === null) {
        const processing = this.#store.findOutboundIntent(`desktop-processing:${thread.id}:${turn.id}`);
        const prompt = textPromptFromItems(turn.items);
        if (processing?.state !== "completed" || prompt === null) continue;
        try {
          await this.#observeDesktopPrompt({ sessionId: thread.id, turnId: turn.id, cwd: thread.cwd, prompt });
        } catch (error) {
          this.#warn(
            `Codex existing task ${thread.id} turn ${turn.id} processing card recovery failed: ${error instanceof Error ? error.message : "unknown error"}`,
          );
        }
        continue;
      }
      if (origin.threadId !== thread.id) continue;
      try {
        await this.#startUiProcessing(thread.id, turn.id, origin.messageId);
      } catch (error) {
        this.#warn(
          `Codex existing task ${thread.id} turn ${turn.id} processing card recovery failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
    }

    const observedTurns = [...(thread.turns ?? [])]
      .filter((turn) => (turn.startedAt ?? turn.completedAt ?? 0) >= this.#observerStartedAt)
      .sort((left, right) => (left.startedAt ?? left.completedAt ?? 0) - (right.startedAt ?? right.completedAt ?? 0));
    for (const turn of observedTurns) {
      const prompt = textPromptFromItems(turn.items);
      if (prompt === null) continue;
      await this.#observeDesktopPrompt({ sessionId: thread.id, turnId: turn.id, cwd: thread.cwd, prompt });
    }

    const turns = [...(thread.turns ?? [])]
      .filter((turn) => {
        if (turn.status !== "completed" || turn.completedAt === null) return false;
        if (turn.completedAt >= this.#observerStartedAt) return true;
        const processing = this.#store.findOutboundIntent(`desktop-processing:${thread.id}:${turn.id}`);
        const reply = this.#store.findOutboundIntent(`desktop-reply:${thread.id}:${turn.id}`);
        return processing?.state === "completed" && reply?.state !== "completed";
      })
      .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
    for (const turn of turns) {
      const observationKey = `${thread.id}:${turn.id}`;
      if (this.#observedTaskTurns.has(observationKey)) continue;
      const visible = turn.items.filter(
        (item): item is Extract<DesktopTurn["items"][number], { type: "agentMessage" }> =>
          item.type === "agentMessage" && item.phase !== "commentary" && item.text.trim().length > 0,
      );
      const final = visible.findLast((item) => item.phase === "final_answer") ?? visible.at(-1);
      if (final === undefined) continue;
      try {
        await this.onHook({
          sessionId: thread.id,
          turnId: turn.id,
          event: "Stop",
          cwd: thread.cwd,
          model: null,
          prompt: null,
          lastAssistantMessage: final.text,
          stopHookActive: false,
        });
      } catch (error) {
        this.#warn(`Codex existing task ${thread.id} turn ${turn.id} reply sync failed: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }
  }

  async reconcileMappedThreads(): Promise<void> {
    if (this.#compatibility.mode !== "full" || this.#threadReader === null) return;
    await Promise.all([false, true].map((archived) => this.#reconcileThreads(archived)));
  }

  async #reconcileThreads(archived: boolean): Promise<void> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < 100; page += 1) {
      try {
        const listed = normalizeThreads(
          await this.#threadReader!.listThreads({ archived, cursor, sourceKinds: ["vscode"], useStateDbOnly: true }),
        );
        for (const thread of listed.threads) {
          if (thread.source !== "vscode" || this.#store.findThreadChatMapping(thread.id) === null) continue;
          await this.#groups.reconcileChatName(threadSummary(thread, archived));
        }
        if (listed.nextCursor === null || seen.has(listed.nextCursor)) return;
        seen.add(listed.nextCursor);
        cursor = listed.nextCursor;
      } catch (error) {
        this.#warn(
          `Codex ${archived ? "archived" : "active"} desktop thread reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
        return;
      }
    }
    this.#warn(`Codex ${archived ? "archived" : "active"} desktop thread reconciliation stopped after 100 pages.`);
  }

  async #recordPrompt(event: HookEnvelope): Promise<void> {
    if (
      event.prompt === null ||
      event.prompt.trim().length === 0 ||
      (event.turnId === null && !hasStableSourceIdentity(event))
    ) return;
    const text = safeDesktopPromptText(event.prompt);
    const intent = this.#store.recordOutboundIntent({
      idempotencyKey: promptIntentKey(event),
      kind: "desktop-prompt",
      payload: { text } satisfies PromptPayload,
    });
    if (intent.state !== "completed") this.#store.completeOutboundIntent(intent.idempotencyKey);
  }

  async #observeDesktopPrompt(input: { sessionId: string; turnId: string; cwd: string; prompt: string }): Promise<void> {
    if (this.#store.findOutboundIntent(`feishu-origin:${input.turnId}`) !== null) return;
    const event: HookEnvelope = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      event: "UserPromptSubmit",
      cwd: input.cwd,
      model: null,
      prompt: input.prompt,
      lastAssistantMessage: null,
      stopHookActive: false,
    };
    await this.#recordPrompt(event);
    const chatId = await this.#chatForDesktopPrompt(input.sessionId);
    if (chatId === null) return;
    const sourceMessageId = await this.#sendDeferredRequest(event, chatId);
    if (sourceMessageId === null || this.#sender.updateStage === undefined) return;
    const processingKey = processingIntentKey(event);
    const processingTurnKey = `${input.sessionId}:${input.turnId}`;
    if (this.#desktopProcessingTurns.has(processingTurnKey)) return;
    this.#desktopProcessingTurns.add(processingTurnKey);
    const render = async (): Promise<object> => {
      const stream = await this.#sender.createReplyStream({
          chatId,
          turnId: turnKey(event),
          sourceMessageId,
          idempotencyKey: replyIntentKey(event),
      });
      await stream.setStopTurnId?.(input.turnId);
      await this.#sender.updateStage!({ chatId, turnId: turnKey(event), label: "正在处理" });
      return {};
    };
    try {
      if (this.#store.findOutboundIntent(processingKey)?.state === "completed") {
        await render();
      } else {
        await this.#runOutbound(
          processingKey,
          "desktop-processing",
          { chatId, sourceMessageId },
          render,
        );
      }
    } catch (error) {
      this.#desktopProcessingTurns.delete(processingTurnKey);
      throw error;
    }
  }

  async #startUiProcessing(threadId: string, turnId: string, sourceMessageId: string): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping?.state !== "active" || this.#sender.updateStage === undefined) return;
    const processingTurnKey = `${threadId}:${turnId}`;
    if (this.#uiProcessingTurns.has(processingTurnKey)) return;
    this.#uiProcessingTurns.add(processingTurnKey);
    const event: HookEnvelope = {
      sessionId: threadId,
      turnId,
      event: "UserPromptSubmit",
      cwd: mapping.cwd ?? mapping.projectKey,
      model: null,
      prompt: null,
      lastAssistantMessage: null,
      stopHookActive: false,
    };
    const render = async (): Promise<object> => {
      const stream = await this.#sender.createReplyStream({
        chatId: mapping.chatId,
        turnId,
        sourceMessageId,
        idempotencyKey: replyIntentKey(event),
      });
      await stream.setStopTurnId?.(turnId);
      await this.#sender.updateStage!({ chatId: mapping.chatId, turnId, label: "正在处理" });
      return {};
    };
    try {
      const processingKey = processingIntentKey(event);
      if (this.#store.findOutboundIntent(processingKey)?.state === "completed") {
        await render();
      } else {
        await this.#runOutbound(
          processingKey,
          "desktop-processing",
          { chatId: mapping.chatId, sourceMessageId },
          render,
        );
      }
    } catch (error) {
      this.#uiProcessingTurns.delete(processingTurnKey);
      throw error;
    }
  }

  async #sendPromptIfMapped(event: HookEnvelope): Promise<void> {
    const chatId = await this.#chatForDesktopPrompt(event.sessionId);
    if (chatId === null) return;
    await this.#sendDeferredRequest(event, chatId);
  }

  async #chatForDesktopPrompt(threadId: string): Promise<string | null> {
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping?.state === "active") return mapping.chatId;
    if (this.#compatibility.mode !== "full" || this.#threadReader === null) return null;
    try {
      const thread = normalizeThread(await this.#threadReader.readThread(threadId));
      return (await this.#groups.ensureChatForFirstReply(threadSummary(thread, false))).chatId;
    } catch (error) {
      this.#warn(`Cannot create a Feishu group for the first desktop prompt: ${error instanceof Error ? error.message : "unknown error"}`);
      return null;
    }
  }

  async #sendDeferredRequest(event: HookEnvelope, chatId: string): Promise<string | null> {
    const prompt = promptFrom(this.#store.findOutboundIntent(promptIntentKey(event)));
    if (prompt === null) return null;
    const key = requestIntentKey(event);
    return this.#runOutbound(key, "desktop-request", { chatId, text: prompt } satisfies RequestPayload, async () => {
      const sent = await this.#sender.sendDesktopRequest({
        chatId,
        turnId: turnKey(event),
        text: safeDesktopPromptText(prompt),
        idempotencyKey: key,
      });
      if (sent.messageId.length === 0) throw new Error("Desktop request sender returned no message ID");
      return sent;
    }).then((result) => result.messageId);
  }

  async #updateStage(event: HookEnvelope): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(event.sessionId);
    const label = stageLabel(event.toolName);
    if (mapping?.state === "active" && this.#sender.updateStage !== undefined) {
      await this.#sender.updateStage({ chatId: mapping.chatId, turnId: turnKey(event), label });
      return;
    }
    // A first-reply chat does not exist yet. Keep only the derived stage, not
    // tool data, so the production sender can apply it when that stream opens.
    this.#store.recordOutboundIntent({ idempotencyKey: stageIntentKey(event), kind: "desktop-stage", payload: { label } });
    this.#store.setOutboundIntentResult(stageIntentKey(event), { label });
  }

  async #completeStop(event: HookEnvelope): Promise<void> {
    if (event.lastAssistantMessage === null || event.lastAssistantMessage.trim().length === 0) {
      this.#store.appendAuditEvent({ kind: "desktop_outbound_empty_reply", threadId: event.sessionId });
      throw new RetryableDesktopOutboundError("Desktop Stop has no assistant reply yet");
    }
    const assistantMessage = event.lastAssistantMessage;
    let chatId = this.#store.findThreadChatMapping(event.sessionId)?.state === "active"
      ? this.#store.findThreadChatMapping(event.sessionId)?.chatId ?? null
      : null;

    if (chatId === null && this.#compatibility.mode === "full" && this.#threadReader !== null) {
      if (event.turnId === null) {
        const message = "Cannot create a Feishu group for a null-turn Stop before a stable source message exists.";
        this.#warn(message);
        this.#store.appendAuditEvent({ kind: "desktop_outbound_null_turn_unmapped", threadId: event.sessionId });
        throw new RetryableDesktopOutboundError(message);
      }
      try {
        const thread = normalizeThread(await this.#threadReader.readThread(event.sessionId));
        chatId = (await this.#groups.ensureChatForFirstReply(threadSummary(thread, false))).chatId;
      } catch (error) {
        const message = `Cannot read desktop thread metadata for first Feishu reply: ${error instanceof Error ? error.message : "unknown error"}`;
        this.#warn(message);
        this.#store.appendAuditEvent({ kind: "desktop_outbound_thread_read_failed", threadId: event.sessionId, details: { mode: this.#compatibility.mode } });
        throw new RetryableDesktopOutboundError(message);
      }
    }

    if (chatId === null) {
      const message = "Codex App Server is outbound-only; cannot create a Feishu group for an unmapped desktop Stop hook.";
      this.#warn(message);
      this.#store.appendAuditEvent({
        kind: "desktop_outbound_unmapped_stop",
        threadId: event.sessionId,
        details: { mode: this.#compatibility.mode, reason: "missing_thread_mapping" },
      });
      throw new RetryableDesktopOutboundError(message);
    }

    await (this.#outbound.get(processingIntentKey(event)) ?? Promise.resolve()).catch(() => undefined);
    const sourceMessageId = await this.#sendDeferredRequest(event, chatId);
    const key = replyIntentKey(event);
    await this.#runOutbound(key, "desktop-reply", { chatId, sourceMessageId }, async () => {
      const stream = await this.#sender.createReplyStream({
          chatId,
          turnId: turnKey(event),
          sourceMessageId,
          idempotencyKey: key,
      });
      await stream.append(safeOutboundText(assistantMessage));
      await stream.finish();
      return {};
    });
  }

  async #completeUiStop(event: HookEnvelope, sourceMessageId: string): Promise<void> {
    if (event.lastAssistantMessage === null || event.lastAssistantMessage.trim().length === 0) {
      this.#store.appendAuditEvent({ kind: "desktop_outbound_empty_reply", threadId: event.sessionId });
      throw new RetryableDesktopOutboundError("Desktop Stop has no assistant reply yet");
    }
    const mapping = this.#store.findThreadChatMapping(event.sessionId);
    if (mapping?.state !== "active") throw new RetryableDesktopOutboundError("Feishu UI input task is no longer mapped");
    await (this.#outbound.get(processingIntentKey(event)) ?? Promise.resolve()).catch(() => undefined);
    const key = replyIntentKey(event);
    await this.#runOutbound(key, "desktop-reply", { chatId: mapping.chatId, sourceMessageId }, async () => {
      const stream = await this.#sender.createReplyStream({
        chatId: mapping.chatId,
        turnId: turnKey(event),
        sourceMessageId,
        idempotencyKey: key,
      });
      await stream.append(safeOutboundText(event.lastAssistantMessage!));
      await stream.finish();
      return {};
    });
  }

  #runOutbound<T extends object>(key: string, kind: string, payload: unknown, operation: () => Promise<T>): Promise<T> {
    const running = this.#outbound.get(key) as Promise<T> | undefined;
    if (running !== undefined) return running;
    const result = (async () => {
      const claimed = this.#store.claimOutboundIntentAttempt({
        intent: { idempotencyKey: key, kind, payload },
        ownerToken: this.#ownerToken,
        now: Date.now(),
        leaseExpiresAt: Date.now() + 15_000,
      });
      const messageId = messageIdFrom(claimed.intent);
      if (claimed.intent.state === "completed") return (messageId === null ? {} : { messageId }) as T;
      if (!claimed.acquired) throw new Error(`Outbound ${kind} is already in progress`);
      try {
        const value = await operation();
        this.#store.completeOutboundIntentAttempt(key, this.#ownerToken, value);
        return value;
      } catch (error) {
        this.#store.resetOutboundIntentAttempt(key, this.#ownerToken);
        throw error;
      }
    })();
    this.#outbound.set(key, result);
    void result.finally(() => {
      if (this.#outbound.get(key) === result) this.#outbound.delete(key);
    }).catch(() => undefined);
    return result;
  }
}

export class RetryableDesktopOutboundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableDesktopOutboundError";
  }
}
