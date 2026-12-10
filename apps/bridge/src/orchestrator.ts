import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";

import type { HookEnvelope } from "@codex-feishu/core/contracts";
import { redactForFeishu, redactSecretsForFeishu } from "@codex-feishu/core/redaction";
import type { OutboundIntent, SyncStore } from "@codex-feishu/core/store";
import { projectAvatarIdentity, type ThreadGroupSummary } from "@codex-feishu/feishu/groups";

const THREAD_LIST_PAGE_SIZE = 20;
const THREAD_RECONCILIATION_CONCURRENCY = 10;
const INCOMPLETE_REPLY_RECOVERY_WINDOW_SECONDS = 60 * 60;

export interface DesktopThread {
  id: string;
  cwd: string;
  projectName?: string | null;
  name: string | null;
  preview: string;
  source: "vscode" | string;
  gitInfo?: { sha: string | null; branch: string | null; originUrl: string | null } | null;
  updatedAt?: number;
  turns?: DesktopTurn[];
  path?: string | null;
}

export interface DesktopTurn {
  id: string;
  error?: unknown;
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
        id?: string;
        clientId?: string | null;
        content: Array<{ type: "text"; text: string }>;
      }
    | { type: "reasoning"; summary: string[] }
    | { type: "processStage"; label: string }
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
  reconcileProjectAppearance?(summary: ThreadGroupSummary): Promise<unknown>;
}

export interface DesktopReplyStream {
  append(text: string): Promise<void>;
  finish(): Promise<void>;
  setStopTurnId?(turnId: string): Promise<void>;
  terminate?(state: "failed" | "interrupted", body: string, options?: { title?: string; notify?: boolean }): Promise<void>;
  updateProcess?(input: { summary?: string; summaryDelta?: string; stage?: string }): Promise<void>;
}

export interface DesktopOutboundSender {
  sendDesktopRequest(input: {
    chatId: string;
    turnId: string;
    text: string;
    idempotencyKey: string;
  }): Promise<{ messageId: string }>;
  createReplyStream(input: {
    threadId?: string;
    chatId: string;
    turnId: string;
    sourceMessageId: string | null;
    idempotencyKey: string;
    initialState?: "queued" | "waiting-result" | "processing";
  }): Promise<DesktopReplyStream>;
  updateStage?(input: { chatId: string; turnId: string; label: string; state?: "queued" | "waiting-result" | "processing" }): Promise<void>;
  updateProcess?(input: { chatId: string; turnId: string; summary?: string; summaryDelta?: string; stage?: string }): Promise<void>;
}

export interface DesktopOutboundOrchestratorOptions {
  store: SyncStore;
  threadReader: DesktopThreadReader | null;
  compatibility: { mode: "full" | "outbound-only" };
  groups: DesktopGroupManager;
  sender: DesktopOutboundSender;
  refreshProjectNames?(): Promise<boolean>;
  projectNameForThread?(threadId: string, cwd?: string | null): string | null;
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

interface RolloutUserMessage {
  id: string | null;
  text: string;
  feishuOrigin: boolean;
  clientId?: string | null;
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

function rolloutMessageRequestIntentKey(threadId: string, turnId: string, message: RolloutUserMessage): string {
  const identity = message.id ?? createHash("sha256").update(message.text).digest("hex");
  return `desktop-request:${threadId}:${turnId}:message:${createHash("sha256").update(identity).digest("hex")}`;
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

function userMessagesFromItems(items: unknown): RolloutUserMessage[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    if (!isRecord(item) || item.type !== "userMessage" || !Array.isArray(item.content)) return [];
    const text = item.content.flatMap((content) =>
      isRecord(content) && content.type === "text" && typeof content.text === "string" && content.text.trim().length > 0
        ? [content.text]
        : [],
    ).join("\n");
    if (text.trim().length === 0 || isInjectedCodexContextMessage(text)) return [];
    const clientId = typeof item.clientId === "string" ? item.clientId : null;
    return [{ id: typeof item.id === "string" ? item.id : null, text, clientId, feishuOrigin: clientId?.startsWith("feishu:") ?? false }];
  });
}

function textPromptFromItems(items: unknown): string | null {
  return userMessagesFromItems(items).find(message => !message.feishuOrigin)?.text ?? null;
}

function finalReplyFromItems(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  const visible = items.flatMap((item) =>
    isRecord(item) &&
    item.type === "agentMessage" &&
    item.phase !== "commentary" &&
    typeof item.text === "string" &&
    item.text.trim().length > 0
      ? [{ text: item.text, final: item.phase === "final_answer" }]
      : [],
  );
  return visible.findLast((item) => item.final)?.text ?? visible.at(-1)?.text ?? null;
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

export function processStageForItem(item: unknown, completed: boolean): string | null {
  if (!isRecord(item) || typeof item.type !== "string") return null;
  const prefix = completed ? "✓" : "→";
  if (item.type === "processStage" && typeof item.label === "string") return item.label;
  if (item.type === "commandExecution" && typeof item.command === "string") {
    return `${prefix} 执行命令：${item.command}`;
  }
  if (item.type === "fileChange") {
    const paths = Array.isArray(item.changes)
      ? item.changes.flatMap((change) => isRecord(change) && typeof change.path === "string" ? [change.path] : []).join("、")
      : "";
    return `${prefix} 修改文件${paths.length === 0 ? "" : `：${paths}`}`;
  }
  if (item.type === "mcpToolCall" && typeof item.tool === "string") {
    return `${prefix} 调用工具：${typeof item.server === "string" ? `${item.server} / ` : ""}${item.tool}`;
  }
  if (item.type === "dynamicToolCall" && typeof item.tool === "string") {
    return `${prefix} 调用工具：${typeof item.namespace === "string" ? `${item.namespace} / ` : ""}${item.tool}`;
  }
  if (item.type === "custom_tool_call" && typeof item.name === "string") return `${prefix} 调用工具：${item.name}`;
  if (item.type === "webSearch") return `${prefix} 查询网络`;
  if (item.type === "imageView") return `${prefix} 查看图片${typeof item.path === "string" ? `：${item.path}` : ""}`;
  if (item.type === "collabAgentToolCall") return `${prefix} 协同处理`;
  if (item.type === "subAgentActivity") return `${prefix} 子任务处理`;
  return null;
}

function reasoningSummaryFromItems(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items.flatMap((item) =>
    isRecord(item) && item.type === "reasoning" && Array.isArray(item.summary)
      ? reasoningSummaryParts(item.summary)
      : [],
  ).join("\n\n");
}

function reasoningSummaryParts(summary: unknown[]): string[] {
  return summary.flatMap((part) => {
    if (typeof part === "string") return part.length === 0 ? [] : [part];
    if (!isRecord(part) || part.type !== "summary_text" || typeof part.text !== "string" || part.text.length === 0) return [];
    return [part.text];
  });
}

function isInjectedCodexContextMessage(text: string): boolean {
  return /^\s*(?:<(?:recommended_plugins|environment_context|permissions|apps_instructions|skills_instructions|plugins_instructions)\b|# AGENTS\.md instructions\b)/u.test(text);
}

// Public reasoning summaries and recent stage markers are close to the end of
// the active rollout. A larger window can include giant tool payloads whose
// JSON representation expands dramatically in memory.
const MAX_ROLLOUT_PROCESS_TAIL_BYTES = 2 * 1024 * 1024;
async function readLatestRolloutProcess(filePath: string): Promise<{
  turnId: string | null;
  completedTurnId: string | null;
  terminalFailures: Array<{ turnId: string; error: unknown }>;
  retrySourceTurnId: string | null;
  prompt: string | null;
  userMessages: RolloutUserMessage[];
  finalMessage: string | null;
  summary: string;
  stages: string[];
}> {
  const file = await open(filePath, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, MAX_ROLLOUT_PROCESS_TAIL_BYTES);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    const records = lines.flatMap((line) => {
      if (line.trim().length === 0) return [];
      try {
        const value = JSON.parse(line) as unknown;
        return isRecord(value) ? [value] : [];
      } catch {
        return [];
      }
    });
    const boundary = records.findLastIndex((record) => record.type === "turn_context");
    const boundaryPayload = boundary >= 0 && isRecord(records[boundary]?.payload) ? records[boundary].payload : null;
    const turnId = typeof boundaryPayload?.turn_id === "string" ? boundaryPayload.turn_id : null;
    const terminalFailures = records.flatMap((record) => {
      const payload = isRecord(record.payload) ? record.payload : null;
      return record.type === "event_msg" &&
        payload?.type === "task_complete" &&
        typeof payload.turn_id === "string" &&
        payload.error !== null &&
        payload.error !== undefined
        ? [{ turnId: payload.turn_id, error: payload.error }]
        : [];
    });
    const summary: string[] = [];
    const stages: string[] = [];
    let completedTurnId: string | null = null;
    const userMessages: RolloutUserMessage[] = [];
    let finalMessage: string | null = null;
    for (const record of records.slice(Math.max(0, boundary))) {
      const payload = isRecord(record.payload) ? record.payload : null;
      if (record.type === "response_item" && payload?.type === "reasoning" && Array.isArray(payload.summary)) {
        summary.push(...reasoningSummaryParts(payload.summary));
        continue;
      }
      if (record.type === "response_item" && payload !== null) {
        if (payload.type === "message" && Array.isArray(payload.content)) {
          const text = payload.content.flatMap((part) =>
            isRecord(part) && (part.type === "input_text" || part.type === "output_text") && typeof part.text === "string"
              ? [part.text]
              : [],
          ).join("\n");
          if (payload.role === "user" && text.length > 0 && !isInjectedCodexContextMessage(text)) {
            const clientId = payload.clientId ?? payload.client_id;
            userMessages.push({
              id: typeof payload.id === "string" && payload.id.length > 0 ? payload.id : null,
              text,
              clientId: typeof clientId === "string" ? clientId : null,
              feishuOrigin: typeof clientId === "string" && clientId.startsWith("feishu:"),
            });
          }
          if (payload.role === "assistant" && payload.phase === "final_answer" && text.length > 0) finalMessage = text;
        }
        const stage = processStageForItem(payload, payload.status !== "in_progress");
        if (stage !== null && stages.at(-1) !== stage) stages.push(stage);
        continue;
      }
      if (record.type === "event_msg" && payload?.type === "task_complete") {
        if (typeof payload.turn_id === "string") completedTurnId = payload.turn_id;
        if (typeof payload.last_agent_message === "string" && payload.last_agent_message.length > 0) finalMessage = payload.last_agent_message;
      }
      if (record.type === "event_msg" && payload?.type === "web_search_end" && stages.at(-1) !== "✓ 查询网络") stages.push("✓ 查询网络");
      if (record.type === "event_msg" && payload?.type === "patch_apply_end" && stages.at(-1) !== "✓ 修改文件") stages.push("✓ 修改文件");
    }
    const priorFailureIndex = boundary <= 0 ? -1 : records.slice(0, boundary).findLastIndex((record) => {
      const payload = isRecord(record.payload) ? record.payload : null;
      return record.type === "event_msg" && payload?.type === "task_complete" && payload.error !== null && payload.error !== undefined;
    });
    const priorFailurePayload = priorFailureIndex < 0 || !isRecord(records[priorFailureIndex]?.payload)
      ? null
      : records[priorFailureIndex].payload;
    const hasNewUserPrompt = priorFailureIndex >= 0 && records.slice(priorFailureIndex + 1, Math.max(boundary + 1, priorFailureIndex + 1)).some((record) => {
      const payload = isRecord(record.payload) ? record.payload : null;
      return record.type === "response_item" && payload?.type === "message" && payload.role === "user";
    });
    const prompt = userMessages.find((message) => !message.feishuOrigin)?.text ?? null;
    const retrySourceTurnId = userMessages.length === 0 && prompt === null &&
      finalMessage !== null &&
      completedTurnId === turnId &&
      !hasNewUserPrompt &&
      typeof priorFailurePayload?.turn_id === "string"
      ? priorFailurePayload.turn_id
      : null;
    return { turnId, completedTurnId, terminalFailures, retrySourceTurnId, prompt, userMessages, finalMessage, summary: summary.join("\n\n"), stages };
  } finally {
    await file.close();
  }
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

export function isSafetyReviewError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const code = error.codexErrorInfo ?? error.codex_error_info;
  return code === "misalignmentPolicyViolation" || code === "misalignment_policy_violation";
}

function terminalFailureBody(state: "failed" | "interrupted", error: unknown): string {
  if (isSafetyReviewError(error) && isRecord(error)) {
    const review = isRecord(error.misalignment) ? error.misalignment : null;
    const explanation = typeof review?.detailedExplanation === "string" && review.detailedExplanation.trim().length > 0
      ? review.detailedExplanation.trim()
      : "未收到完整审查说明，请在电脑端查看。";
    return redactSecretsForFeishu(`任务因安全审查暂停，请在电脑端查看并确认是否继续。\n\n**检测到的内容**\n\n${explanation}`);
  }
  if (state === "interrupted") return "任务已中断。";
  const details: string[] = [];
  if (isRecord(error)) {
    if (typeof error.message === "string" && error.message.trim().length > 0) details.push(error.message.trim());
    if (typeof error.additionalDetails === "string" && error.additionalDetails.trim().length > 0) {
      details.push(error.additionalDetails.trim());
    }
    const codexErrorInfo = error.codexErrorInfo ?? error.codex_error_info;
    if (codexErrorInfo !== null && codexErrorInfo !== undefined) {
      const info = typeof codexErrorInfo === "string" ? codexErrorInfo : JSON.stringify(codexErrorInfo);
      details.push(`错误类型：${info}`);
    }
  } else if (typeof error === "string" && error.trim().length > 0) {
    details.push(error.trim());
  }
  return redactSecretsForFeishu(details.length === 0 ? "执行失败。" : details.join("\n\n"));
}

function threadSummary(thread: DesktopThread, archived: boolean): ThreadGroupSummary {
  // Codex's explicit sidebar assignment is authoritative. A projectless task
  // can still run inside a Git checkout; its cwd basename is not a project
  // name and must not leak into the Feishu avatar or group description.
  const project = thread.projectName?.trim() || null;
  const title = threadTitle(thread);
  return {
    threadId: thread.id,
    projectKey: thread.cwd,
    project,
    thread: redactForFeishu(title),
    archived,
  };
}

function normalizedThreadName(value: string | null | undefined): string | null {
  const normalized = value?.replace(/\s+/gu, " ").trim() ?? "";
  return normalized.length === 0 ? null : normalized;
}

function isPreviewMetadataLine(line: string): boolean {
  return /^(?:#|<|>|\[?image\b|Distinguish instructions\b)/iu.test(line) ||
    /^[\[\]{}(),;]+$/u.test(line) ||
    /^"(?:[^"\\]|\\.)+"\s*:/u.test(line) ||
    /^(?:数据|内容|日志|输入|输出)(?:如下)?[：:]?$/u.test(line);
}

function threadTitle(thread: DesktopThread): string {
  const explicitName = normalizedThreadName(thread.name);
  if (explicitName !== null) return explicitName;

  const preview = thread.preview.trim();
  if (preview.length === 0) return "Codex 任务";
  if (/[\r\n]/u.test(preview)) {
    // The preview may be either Codex's structured request envelope or a
    // multi-line issue report followed by the actual request. Prefer the last
    // meaningful request line so group names do not expose attachment metadata
    // or issue fields such as account/device identifiers.
    const requestSections = preview.split(/^## My request:\s*$/gmu);
    const requestBody = requestSections.length > 1 ? requestSections.at(-1)! : preview;
    const meaningfulLine = requestBody
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .findLast((line) => !isPreviewMetadataLine(line));
    return normalizedThreadName(meaningfulLine) ?? "Codex 任务";
  }
  return normalizedThreadName(preview) ?? "Codex 任务";
}

function hasSuspiciousStoredChatName(value: string | null): boolean {
  if (value === null) return false;
  return value === "Codex 任务" || isPreviewMetadataLine(value.trim()) || /[\r\n]/u.test(value) || value.includes("# Files mentioned by the user:") || value.includes("<response-annotations>");
}

/** Mirrors desktop-origin Codex hooks only; it never starts or steers a Codex turn. */
export class DesktopOutboundOrchestrator {
  readonly #store: SyncStore;
  readonly #threadReader: DesktopThreadReader | null;
  readonly #compatibility: DesktopOutboundOrchestratorOptions["compatibility"];
  readonly #groups: DesktopGroupManager;
  readonly #sender: DesktopOutboundSender;
  readonly #refreshProjectNames: (() => Promise<boolean>) | undefined;
  readonly #projectNameForThread: ((threadId: string, cwd?: string | null) => string | null) | undefined;
  readonly #warn: (message: string) => void;
  readonly #timers: Required<DesktopOutboundOrchestratorOptions>["timers"];
  readonly #now: () => number;
  readonly #observerStartedAt: number;
  readonly #outbound = new Map<string, Promise<unknown>>();
  readonly #observedTaskUpdates = new Map<string, number>();
  readonly #observedTaskTurns = new Set<string>();
  readonly #uiProcessingTurns = new Set<string>();
  readonly #desktopProcessingTurns = new Set<string>();
  readonly #recoveredProcessStreams = new Set<string>();
  readonly #observedProcessSnapshots = new Map<string, string>();
  readonly #threadMetadataReconciliations = new Map<string, Promise<void>>();
  readonly #ownerToken = randomUUID();
  #existingTaskTimer: ReturnType<typeof setInterval> | undefined;
  #mappedReconciliation: Promise<void> | undefined;
  #projectAppearanceRepair: Promise<void> | undefined;
  #existingTaskReconciliation: Promise<void> | undefined;
  #recoveredPersistedIncompleteReplies = false;
  readonly #reconciliations = new Set<Promise<void>>();
  readonly #hooks = new Set<Promise<{ continuationPrompt: string | null }>>();

  constructor(options: DesktopOutboundOrchestratorOptions) {
    this.#store = options.store;
    this.#threadReader = options.threadReader;
    this.#compatibility = options.compatibility;
    this.#groups = options.groups;
    this.#sender = options.sender;
    this.#refreshProjectNames = options.refreshProjectNames;
    this.#projectNameForThread = options.projectNameForThread;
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
    const method = typeof notification.method === "string" ? notification.method : "";
    const eventThreadId = typeof notification.params.threadId === "string" ? notification.params.threadId : null;
    if (method === "thread/name/updated" && eventThreadId !== null) {
      const threadName = normalizedThreadName(
        typeof notification.params.threadName === "string" ? notification.params.threadName : null,
      );
      const mapping = this.#store.findThreadChatMapping(eventThreadId);
      if (threadName !== null && mapping?.state === "active") {
        await this.#groups.reconcileChatName({
          threadId: eventThreadId,
          projectKey: mapping.projectKey,
          project: null,
          thread: redactForFeishu(threadName),
          archived: mapping.expectedName?.startsWith("[已归档] ") ?? false,
        });
      }
      return;
    }
    if (method === "turn/started" || method === "turn/completed") {
      await this.#refreshProjectNamesForTaskActivity();
      if (eventThreadId !== null) this.#scheduleThreadMetadataReconciliation(eventThreadId);
    }
    const eventTurnId = typeof notification.params.turnId === "string" ? notification.params.turnId : null;
    if (eventThreadId !== null && eventTurnId !== null && this.#sender.updateProcess !== undefined) {
      const mapping = this.#store.findThreadChatMapping(eventThreadId);
      if (mapping?.state === "active") {
        if (method === "item/reasoning/summaryTextDelta" && typeof notification.params.delta === "string") {
          await this.#sender.updateProcess({ chatId: mapping.chatId, turnId: eventTurnId, summaryDelta: notification.params.delta });
          return;
        }
        if (method === "item/started" || method === "item/completed") {
          const stage = processStageForItem(notification.params.item, method === "item/completed");
          if (stage !== null) await this.#sender.updateProcess({ chatId: mapping.chatId, turnId: eventTurnId, stage });
          return;
        }
      }
    }
    const { threadId, turn } = notification.params;
    if (typeof threadId !== "string" || !isRecord(turn) || typeof turn.id !== "string") return;
    this.#bindQueuedInputs(threadId, turn.id, userMessagesFromItems(turn.items));
    if (notification.method === "turn/completed") {
      if (turn.status === "failed" || turn.status === "interrupted") {
        await this.#completeTerminalFailure(threadId, turn.id, turn.status, turn.error);
        return;
      }
      if (turn.status !== "completed") return;
      const finalReply = finalReplyFromItems(turn.items);
      if (finalReply !== null) {
        const mapping = this.#store.findThreadChatMapping(threadId);
        await this.#handleHook({
          sessionId: threadId,
          turnId: turn.id,
          event: "Stop",
          cwd: mapping?.cwd ?? mapping?.projectKey ?? "",
          model: null,
          prompt: null,
          lastAssistantMessage: finalReply,
          stopHookActive: false,
        }, false);
        this.#observedTaskTurns.add(`${threadId}:${turn.id}`);
      }
      return;
    }
    if (notification.method !== "turn/started") return;
    const prompt = textPromptFromItems(turn.items);
    if (prompt !== null) this.#store.bindUiInputTurn({ threadId, turnId: turn.id, prompt });
    const uiOrigin = uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turn.id}`));
    if (uiOrigin !== null) {
      await this.#startUiProcessing(threadId, turn.id, uiOrigin.messageId);
      return;
    }
    if (prompt === null) return;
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
        threadId,
        chatId: mapping.chatId,
        turnId,
        sourceMessageId,
        idempotencyKey: `desktop-reply:${threadId}:${turnId}`,
      });
      if (stream.terminate === undefined) throw new Error("Desktop reply stream cannot render terminal failures");
      await stream.terminate(state, terminalFailureBody(state, error), isSafetyReviewError(error)
        ? { title: "安全审查暂停", notify: true }
        : undefined);
      return {};
    });
  }

  async #handleHook(event: HookEnvelope, reconcileMetadata = true): Promise<{ continuationPrompt: string | null }> {
    this.#store.touchThreadObservation(event.sessionId, this.#now());
    if (event.event === "UserPromptSubmit" || event.event === "Stop") {
      await this.#refreshProjectNamesForTaskActivity();
      if (reconcileMetadata) this.#scheduleThreadMetadataReconciliation(event.sessionId);
    }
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
        this.#scheduleThreadMetadataReconciliation(event.sessionId);
        return { continuationPrompt: null };
      case "SessionStart":
        return { continuationPrompt: null };
    }
  }

  start(): void {
    this.#scheduleProjectAppearanceRepair();
    this.#scheduleSuspiciousNameRepair();
    this.#scheduleExistingTaskReplyReconciliation();
    if (this.#existingTaskTimer !== undefined) return;
    this.#existingTaskTimer = this.#timers.setInterval(() => {
      this.#scheduleExistingTaskReplyReconciliation();
    }, 5_000);
    unrefTimer(this.#existingTaskTimer);
  }

  #scheduleSuspiciousNameRepair(): void {
    if (this.#compatibility.mode !== "full" || this.#threadReader === null) return;
    const mappings = this.#store.listActiveThreadChatMappings().filter((mapping) =>
      hasSuspiciousStoredChatName(mapping.expectedName),
    );
    if (mappings.length === 0) return;
    const repair = (async () => {
      for (let offset = 0; offset < mappings.length; offset += THREAD_RECONCILIATION_CONCURRENCY) {
        const batch = mappings.slice(offset, offset + THREAD_RECONCILIATION_CONCURRENCY);
        await Promise.all(batch.map(async (mapping) => {
          try {
            const thread = normalizeThread(await this.#threadReader!.readThread(mapping.threadId, false));
            await this.#groups.reconcileChatName(threadSummary(
              thread,
              mapping.expectedName?.startsWith("[已归档] ") ?? false,
            ));
          } catch (error) {
            this.#warn(`Codex stored task name repair failed: ${error instanceof Error ? error.message : "unknown error"}`);
          }
        }));
      }
    })();
    this.#reconciliations.add(repair);
    void repair.finally(() => this.#reconciliations.delete(repair));
  }

  async close(): Promise<void> {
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

  async #refreshProjectNamesForTaskActivity(): Promise<void> {
    if (this.#refreshProjectNames === undefined) return;
    try {
      if (await this.#refreshProjectNames()) this.#scheduleProjectAppearanceRepair();
    } catch (error) {
      this.#warn(`Codex project name refresh failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  #scheduleProjectAppearanceRepair(): void {
    if (
      this.#projectNameForThread === undefined ||
      this.#groups.reconcileProjectAppearance === undefined ||
      this.#projectAppearanceRepair !== undefined
    ) return;
    const repair = (async () => {
      const mappings = this.#store.listActiveThreadChatMappings();
      for (let offset = 0; offset < mappings.length; offset += THREAD_RECONCILIATION_CONCURRENCY) {
        const batch = mappings.slice(offset, offset + THREAD_RECONCILIATION_CONCURRENCY);
        await Promise.all(batch.map(async (mapping) => {
          const project = this.#projectNameForThread!(mapping.threadId, mapping.cwd)?.trim() || null;
          if (this.#store.findChatProjectAvatar(mapping.chatId)?.projectKey === projectAvatarIdentity(project)) return;
          try {
            await this.#groups.reconcileProjectAppearance!({
              threadId: mapping.threadId,
              projectKey: mapping.projectKey,
              project,
              thread: mapping.expectedName?.trim() || "Codex 任务",
              archived: mapping.expectedName?.startsWith("[已归档] ") ?? false,
            });
          } catch (error) {
            this.#warn(`Codex stored project appearance repair failed: ${error instanceof Error ? error.message : "unknown error"}`);
          }
        }));
      }
    })();
    this.#projectAppearanceRepair = repair;
    this.#reconciliations.add(repair);
    void repair.finally(() => {
      if (this.#projectAppearanceRepair === repair) this.#projectAppearanceRepair = undefined;
      this.#reconciliations.delete(repair);
    });
  }

  #scheduleThreadMetadataReconciliation(threadId: string): void {
    if (
      this.#compatibility.mode !== "full" ||
      this.#threadReader === null ||
      this.#store.findThreadChatMapping(threadId)?.state !== "active" ||
      this.#threadMetadataReconciliations.has(threadId)
    ) return;
    const reconciliation = (async () => {
      const thread = normalizeThread(await this.#threadReader!.readThread(threadId, false));
      const summary = threadSummary(thread, false);
      await this.#groups.reconcileProjectAppearance?.(summary);
      await this.#groups.reconcileChatName(summary);
    })().catch((error) => {
      this.#warn(`Codex task metadata reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    });
    this.#threadMetadataReconciliations.set(threadId, reconciliation);
    this.#reconciliations.add(reconciliation);
    void reconciliation.finally(() => {
      if (this.#threadMetadataReconciliations.get(threadId) === reconciliation) {
        this.#threadMetadataReconciliations.delete(threadId);
      }
      this.#reconciliations.delete(reconciliation);
    });
  }

  #scheduleReconciliation(): void {
    if (this.#mappedReconciliation !== undefined) return;
    const reconciliation = this.reconcileMappedThreads().catch((error) => {
      this.#warn(`Codex desktop thread reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    });
    this.#mappedReconciliation = reconciliation;
    this.#reconciliations.add(reconciliation);
    void reconciliation.finally(() => {
      if (this.#mappedReconciliation === reconciliation) this.#mappedReconciliation = undefined;
      this.#reconciliations.delete(reconciliation);
    });
  }

  #scheduleExistingTaskReplyReconciliation(): void {
    if (this.#existingTaskReconciliation !== undefined) return;
    const reconciliation = this.reconcileExistingTaskReplies().catch((error) => {
      this.#warn(`Codex existing task reply reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    });
    this.#existingTaskReconciliation = reconciliation;
    this.#reconciliations.add(reconciliation);
    void reconciliation.finally(() => {
      if (this.#existingTaskReconciliation === reconciliation) this.#existingTaskReconciliation = undefined;
      this.#reconciliations.delete(reconciliation);
    });
  }

  async reconcileExistingTaskReplies(): Promise<void> {
    if (this.#compatibility.mode !== "full" || this.#threadReader === null) return;
    if (!this.#recoveredPersistedIncompleteReplies) {
      await this.#recoverPersistedIncompleteReplies();
      this.#recoveredPersistedIncompleteReplies = true;
    }
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < 100; page += 1) {
      const listed = normalizeThreads(await this.#threadReader.listThreads({
        archived: false,
        cursor,
        limit: THREAD_LIST_PAGE_SIZE,
        sortKey: "updated_at",
        sortDirection: "desc",
        sourceKinds: ["vscode"],
        useStateDbOnly: true,
      }));
      let reachedRecoveryBoundary = false;
      for (const listedThread of listed.threads) {
        const updatedAt = listedThread.updatedAt ?? 0;
        if (updatedAt < this.#observerStartedAt - INCOMPLETE_REPLY_RECOVERY_WINDOW_SECONDS) {
          reachedRecoveryBoundary = true;
          continue;
        }
        const hasMappedChat = this.#store.findThreadChatMapping(listedThread.id) !== null;
        if (
          listedThread.source !== "vscode" ||
          (updatedAt < this.#observerStartedAt && !hasMappedChat) ||
          (this.#observedTaskUpdates.get(listedThread.id) ?? -1) >= updatedAt
        ) continue;
        try {
          if (typeof listedThread.path === "string" && listedThread.path.length > 0) {
            // Never request the complete desktop history when the local
            // rollout is available. thread/read(includeTurns=true) emits one
            // unbounded JSONL value and can starve the shared inbound channel.
            const reconciled = await this.#syncRolloutProcess(listedThread);
            if (reconciled) this.#observedTaskUpdates.set(listedThread.id, updatedAt);
            continue;
          }
          const thread = normalizeThread(await this.#threadReader.readThread(listedThread.id, true));
          const reconciled = await this.#syncObservedThreadReplies(thread);
          const awaitingQueuedResult = (thread.turns ?? []).some(turn =>
            turn.status === "interrupted" && turn.completedAt === null &&
            uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turn.id}`)) !== null,
          );
          if (reconciled && !awaitingQueuedResult && !(thread.turns ?? []).some((turn) => turn.status === "inProgress")) {
            this.#observedTaskUpdates.set(listedThread.id, updatedAt);
          }
        } catch (error) {
          this.#warn(`Codex existing task ${listedThread.id} reply read failed: ${error instanceof Error ? error.message : "unknown error"}`);
        }
      }
      // Results are ordered newest-first. Once the recovery boundary is
      // reached, all later pages are historical and must not be scanned.
      if (reachedRecoveryBoundary) return;
      if (listed.nextCursor === null || seen.has(listed.nextCursor)) return;
      seen.add(listed.nextCursor);
      cursor = listed.nextCursor;
    }
    this.#warn("Codex existing task reply reconciliation stopped after 100 pages.");
  }

  async #recoverPersistedIncompleteReplies(): Promise<void> {
    // A prior process can finish the remote card and durable outbound intent,
    // then exit before recording the local card state. Reconcile that certain
    // outcome before selecting work that still needs remote recovery.
    this.#store.reconcileCompletedReplyCardStates();
    const processingTurnIds = this.#store.listProcessingReplyTurnIds();
    if (processingTurnIds.length === 0) return;
    const candidates = this.#store.listActiveThreadChatMappings().filter((mapping) =>
      processingTurnIds.some((turnId) =>
        this.#store.findOutboundIntent(`desktop-processing:${mapping.threadId}:${turnId}`)?.state === "completed" &&
        this.#store.findOutboundIntent(`desktop-reply:${mapping.threadId}:${turnId}`)?.state !== "completed",
      ),
    );
    for (let offset = 0; offset < candidates.length; offset += THREAD_RECONCILIATION_CONCURRENCY) {
      const batch = candidates.slice(offset, offset + THREAD_RECONCILIATION_CONCURRENCY);
      await Promise.all(batch.map(async (mapping) => {
        const thread = normalizeThread(await this.#threadReader!.readThread(mapping.threadId, true));
        await this.#syncObservedThreadReplies(thread);
      }));
    }
  }

  async #syncObservedThreadReplies(thread: DesktopThread): Promise<boolean> {
    if (await this.#syncRolloutProcess(thread)) return true;
    const turns = [...(thread.turns ?? [])].sort(
      (left, right) => (left.startedAt ?? left.completedAt ?? 0) - (right.startedAt ?? right.completedAt ?? 0),
    );
    let reconciled = true;
    for (const turn of turns) {
      try {
        await this.#syncObservedTurnReply(thread, turn);
      } catch (error) {
        reconciled = false;
        this.#warn(`Codex existing task ${thread.id} turn ${turn.id} sync failed: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }
    return reconciled;
  }

  async #syncObservedTurnReply(thread: DesktopThread, turn: DesktopTurn): Promise<void> {
    if (this.#store.findOutboundIntent(`desktop-terminal:${thread.id}:${turn.id}:interrupted`)?.state === "completed") return;
    this.#bindQueuedInputs(thread.id, turn.id, userMessagesFromItems(turn.items));
    const prompt = textPromptFromItems(turn.items);
    const processing = this.#store.findOutboundIntent(`desktop-processing:${thread.id}:${turn.id}`);
    const recoveryBoundary = this.#store.findThreadChatMapping(thread.id)?.state === "active" &&
      this.#store.findOutboundIntent(`desktop-prompt:${thread.id}:${turn.id}`) !== null
      ? this.#observerStartedAt - INCOMPLETE_REPLY_RECOVERY_WINDOW_SECONDS
      : this.#observerStartedAt;
    const recent = (turn.startedAt ?? turn.completedAt ?? 0) >= recoveryBoundary;
    if (prompt !== null && recent && this.#store.findOutboundIntent(`feishu-origin:${turn.id}`) === null) {
      const event: HookEnvelope = { sessionId: thread.id, turnId: turn.id, cwd: thread.cwd, prompt, event: "UserPromptSubmit", model: null, lastAssistantMessage: null, stopHookActive: false };
      await this.#recordPrompt(event);
      const chatId = await this.#chatForDesktopPrompt(thread.id);
      if (chatId !== null) await this.#sendDeferredRequest(event, chatId);
      await this.#syncAdditionalRolloutInputs(thread.id, turn.id, turn.items.flatMap((item) => {
        if (item.type !== "userMessage") return [];
        const text = item.content.map((part) => part.text).join("\n");
        if (isInjectedCodexContextMessage(text) || text.trim().length === 0) return [];
        return [{ id: item.id ?? null, text, feishuOrigin: item.clientId?.startsWith("feishu:") ?? false }];
      }));
    }
    const origin = uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turn.id}`));
    // A desktop-owned unfinished turn is persisted as interrupted while it
    // runs. Only a real completion timestamp/event makes that status terminal.
    // Queue consumption proves receipt, not a live running/stopped state.
    const awaitingDesktopResult = origin !== null && turn.status === "interrupted" && turn.completedAt === null;
    if (turn.status === "inProgress" || awaitingDesktopResult) {
      try {
        if (origin !== null && origin.threadId === thread.id) {
          await this.#startUiProcessing(thread.id, turn.id, origin.messageId, awaitingDesktopResult ? "waiting-result" : "processing");
        } else if (
          prompt !== null &&
          ((turn.startedAt ?? 0) >= this.#observerStartedAt || processing?.state === "completed")
        ) {
          await this.#observeDesktopPrompt({ sessionId: thread.id, turnId: turn.id, cwd: thread.cwd, prompt });
        }
        await this.#syncProcessSnapshot(thread.id, turn);
      } catch (error) {
        this.#warn(
          `Codex existing task ${thread.id} turn ${turn.id} processing card recovery failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
      return;
    }

    if (origin !== null && turn.completedAt !== null && (turn.status === "interrupted" || turn.status === "failed")) {
      await this.#completeTerminalFailure(thread.id, turn.id, turn.status, turn.error);
      return;
    }
    if (turn.status === "failed" && isSafetyReviewError(turn.error)) {
      if ((turn.completedAt ?? 0) >= this.#observerStartedAt || processing?.state === "completed") {
        await this.#completeTerminalFailure(thread.id, turn.id, "failed", turn.error);
      }
      return;
    }
    if (turn.status !== "completed" || turn.completedAt === null) return;
    if (turn.completedAt < recoveryBoundary && processing?.state !== "completed" &&
      uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turn.id}`)) === null) return;
    const observationKey = `${thread.id}:${turn.id}`;
    if (this.#observedTaskTurns.has(observationKey)) return;
    if (prompt !== null && turn.completedAt >= this.#observerStartedAt) {
      await this.#observeDesktopPrompt({ sessionId: thread.id, turnId: turn.id, cwd: thread.cwd, prompt });
    }
    const visible = turn.items.filter(
      (item): item is Extract<DesktopTurn["items"][number], { type: "agentMessage" }> =>
        item.type === "agentMessage" && item.phase !== "commentary" && item.text.trim().length > 0,
    );
    const final = visible.findLast((item) => item.phase === "final_answer") ?? visible.at(-1);
    if (final === undefined) return;
    try {
      await this.#syncProcessSnapshot(thread.id, turn);
      await this.#handleHook({
        sessionId: thread.id,
        turnId: turn.id,
        event: "Stop",
        cwd: thread.cwd,
        model: null,
        prompt: null,
        lastAssistantMessage: final.text,
        stopHookActive: false,
      }, false);
    } catch (error) {
      this.#warn(`Codex existing task ${thread.id} turn ${turn.id} reply sync failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  async #syncRolloutProcess(thread: DesktopThread): Promise<boolean> {
    if (this.#sender.updateProcess === undefined || typeof thread.path !== "string" || thread.path.length === 0) return false;
    const snapshot = await readLatestRolloutProcess(thread.path);
    const repairedFailures = new Set<string>();
    for (const failure of snapshot.terminalFailures) {
      if (failure.turnId === snapshot.retrySourceTurnId) continue;
      const processing = this.#store.findOutboundIntent(`desktop-processing:${thread.id}:${failure.turnId}`);
      const reply = this.#store.findOutboundIntent(`desktop-reply:${thread.id}:${failure.turnId}`);
      if (processing?.state !== "completed" || reply?.state === "completed") continue;
      await this.#completeTerminalFailure(thread.id, failure.turnId, "failed", failure.error);
      repairedFailures.add(failure.turnId);
    }
    const observedTurnId = snapshot.completedTurnId ?? snapshot.turnId;
    if (observedTurnId === null) return false;
    if (repairedFailures.has(observedTurnId)) return true;
    const turnId = snapshot.retrySourceTurnId ?? observedTurnId;
    if (this.#store.findOutboundIntent(`desktop-terminal:${thread.id}:${turnId}:interrupted`)?.state === "completed") return true;
    this.#bindQueuedInputs(thread.id, turnId, snapshot.userMessages);
    await this.#syncAdditionalRolloutInputs(thread.id, turnId, snapshot.userMessages);
    if (this.#store.findOutboundIntent(`desktop-reply:${thread.id}:${turnId}`)?.state === "completed") return true;

    // The rollout tail is authoritative for recovery: only its current turn
    // may be discovered or resumed. Historical incomplete database rows must
    // never select a different card.
    const processing = this.#store.findOutboundIntent(`desktop-processing:${thread.id}:${turnId}`);
    const discoveredNow = processing?.state !== "completed";
    if (discoveredNow) {
      const origin = uiOriginFrom(this.#store.findOutboundIntent(`feishu-origin:${turnId}`));
      if (origin !== null) {
        await this.#startUiProcessing(thread.id, turnId, origin.messageId);
      } else {
        if (snapshot.prompt === null) return false;
        await this.#observeDesktopPrompt({ sessionId: thread.id, turnId, cwd: thread.cwd, prompt: snapshot.prompt });
      }
    }
    const mapping = this.#store.findThreadChatMapping(thread.id);
    if (mapping?.state !== "active") return false;
    const fingerprint = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const key = `${thread.id}:${turnId}`;
    if (this.#observedProcessSnapshots.get(key) === fingerprint) return false;
    if (!discoveredNow && !this.#uiProcessingTurns.has(key)) await this.#ensureRecoveredProcessStream(thread.id, turnId, mapping.chatId);
    this.#observedProcessSnapshots.set(key, fingerprint);
    await this.#sender.updateProcess({ chatId: mapping.chatId, turnId, summary: snapshot.summary });
    for (const stage of snapshot.stages) await this.#sender.updateProcess({ chatId: mapping.chatId, turnId, stage });
    if (snapshot.finalMessage !== null && snapshot.completedTurnId === observedTurnId) {
      if (snapshot.prompt !== null) {
        await this.#observeDesktopPrompt({ sessionId: thread.id, turnId, cwd: thread.cwd, prompt: snapshot.prompt });
      }
      await this.#handleHook({
        sessionId: thread.id,
        turnId,
        event: "Stop",
        cwd: thread.cwd,
        model: null,
        prompt: null,
        lastAssistantMessage: snapshot.finalMessage,
        stopHookActive: false,
      }, false);
      return true;
    }
    return false;
  }

  #bindQueuedInputs(threadId: string, turnId: string, messages: readonly RolloutUserMessage[]): void {
    // Bind before suppressing Feishu's mirrored prompt. The queue preserves
    // clientId, so identical prompts must not bind a different queued input.
    for (const message of messages) {
      if (!message.feishuOrigin || !message.clientId?.startsWith("feishu:")) continue;
      this.#store.bindUiInputTurn({ threadId, turnId, prompt: message.text, messageId: message.clientId.slice("feishu:".length), now: this.#now() });
    }
  }

  async #syncAdditionalRolloutInputs(
    threadId: string,
    turnId: string,
    messages: readonly RolloutUserMessage[],
  ): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping?.state !== "active") return;
    for (const message of messages.slice(1)) {
      if (message.feishuOrigin) continue;
      const text = safeDesktopPromptText(message.text);
      if (text.length === 0) continue;
      await this.#sendDesktopInput({
        chatId: mapping.chatId,
        turnId,
        text,
        idempotencyKey: rolloutMessageRequestIntentKey(threadId, turnId, message),
      });
    }
  }

  async #ensureRecoveredProcessStream(threadId: string, turnId: string, chatId: string): Promise<void> {
    const key = `${threadId}:${turnId}`;
    if (this.#recoveredProcessStreams.has(key)) return;
    this.#recoveredProcessStreams.add(key);
    const processing = this.#store.findOutboundIntent(`desktop-processing:${threadId}:${turnId}`);
    const sourceMessageId = isRecord(processing?.payload) && typeof processing.payload.sourceMessageId === "string"
      ? processing.payload.sourceMessageId
      : null;
    try {
      const stream = await this.#sender.createReplyStream({
        threadId,
        chatId,
        turnId,
        sourceMessageId,
        idempotencyKey: `desktop-reply:${threadId}:${turnId}`,
      });
      await stream.setStopTurnId?.(turnId);
    } catch (error) {
      this.#recoveredProcessStreams.delete(key);
      throw error;
    }
  }

  async #syncProcessSnapshot(threadId: string, turn: DesktopTurn): Promise<void> {
    if (this.#sender.updateProcess === undefined) return;
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping?.state !== "active") return;
    const summary = reasoningSummaryFromItems(turn.items);
    const stages = turn.items.flatMap((item) => {
      const stage = processStageForItem(item, true);
      return stage === null ? [] : [stage];
    });
    const fingerprint = createHash("sha256").update(JSON.stringify([summary, stages])).digest("hex");
    const key = `${threadId}:${turn.id}`;
    if (this.#observedProcessSnapshots.get(key) === fingerprint) return;
    this.#observedProcessSnapshots.set(key, fingerprint);
    await this.#sender.updateProcess({ chatId: mapping.chatId, turnId: turn.id, summary });
    for (const stage of stages) await this.#sender.updateProcess({ chatId: mapping.chatId, turnId: turn.id, stage });
  }

  async reconcileMappedThreads(): Promise<void> {
    if (this.#compatibility.mode !== "full" || this.#threadReader === null) return;
    await Promise.all([false, true].map((archived) => this.#reconcileThreads(archived)));
  }

  async #reconcileThreads(archived: boolean): Promise<void> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    const summaries: ThreadGroupSummary[] = [];
    for (let page = 0; page < 100; page += 1) {
      try {
        const listed = normalizeThreads(
          await this.#threadReader!.listThreads({
            archived,
            cursor,
            limit: THREAD_LIST_PAGE_SIZE,
            sourceKinds: ["vscode"],
            useStateDbOnly: true,
          }),
        );
        summaries.push(...listed.threads.flatMap((thread) =>
          thread.source === "vscode" && this.#store.findThreadChatMapping(thread.id) !== null
            ? [threadSummary(thread, archived)]
            : [],
        ));
        if (listed.nextCursor === null || seen.has(listed.nextCursor)) break;
        seen.add(listed.nextCursor);
        cursor = listed.nextCursor;
      } catch (error) {
        this.#warn(
          `Codex ${archived ? "archived" : "active"} desktop thread reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
        return;
      }
    }
    if (cursor !== null && seen.size >= 100) {
      this.#warn(`Codex ${archived ? "archived" : "active"} desktop thread reconciliation stopped after 100 pages.`);
    }
    if (this.#groups.reconcileProjectAppearance !== undefined) {
      await this.#runThreadReconciliationBatches(summaries, "project appearance", (summary) =>
        this.#groups.reconcileProjectAppearance!(summary),
      );
    }
    await this.#runThreadReconciliationBatches(summaries, "task", (summary) =>
      this.#groups.reconcileChatName(summary),
    );
  }

  async #runThreadReconciliationBatches(
    summaries: readonly ThreadGroupSummary[],
    kind: string,
    operation: (summary: ThreadGroupSummary) => Promise<unknown>,
  ): Promise<void> {
    for (let offset = 0; offset < summaries.length; offset += THREAD_RECONCILIATION_CONCURRENCY) {
      const batch = summaries.slice(offset, offset + THREAD_RECONCILIATION_CONCURRENCY);
      await Promise.all(batch.map(async (summary) => {
        try {
          await operation(summary);
        } catch (error) {
          this.#warn(
            `Codex desktop ${kind} reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}`,
          );
        }
      }));
    }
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
          threadId: input.sessionId,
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

  async #startUiProcessing(threadId: string, turnId: string, sourceMessageId: string, state: "processing" | "waiting-result" = "processing"): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping?.state !== "active" || this.#sender.updateStage === undefined) return;
    const processingTurnKey = `${threadId}:${turnId}`;
    if (this.#uiProcessingTurns.has(processingTurnKey)) {
      // A later live start may refine a historical "waiting for result" card.
      const stage = this.#store.findOutboundIntent(`desktop-stage:${turnId}`)?.result;
      if (state === "processing" && isRecord(stage) && stage.state === "waiting-result") {
        await this.#sender.updateStage({ chatId: mapping.chatId, turnId, label: "正在处理", state });
      }
      return;
    }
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
        threadId,
        chatId: mapping.chatId,
        turnId,
        sourceMessageId,
        idempotencyKey: replyIntentKey(event),
        initialState: state,
      });
      await stream.setStopTurnId?.(turnId);
      await this.#sender.updateStage!({ chatId: mapping.chatId, turnId,
        label: state === "waiting-result" ? "已接收，等待结果（实时状态待确认）" : "正在处理",
        ...(state === "processing" ? {} : { state }),
      });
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
    return this.#sendDesktopInput({
      chatId,
      turnId: turnKey(event),
      text: safeDesktopPromptText(prompt),
      idempotencyKey: requestIntentKey(event),
    });
  }

  async #sendDesktopInput(input: {
    chatId: string;
    turnId: string;
    text: string;
    idempotencyKey: string;
  }): Promise<string> {
    return this.#runOutbound(
      input.idempotencyKey,
      "desktop-request",
      { chatId: input.chatId, text: input.text } satisfies RequestPayload,
      async () => {
        const sent = await this.#sender.sendDesktopRequest(input);
        if (sent.messageId.length === 0) throw new Error("Desktop request sender returned no message ID");
        return sent;
      },
    ).then((result) => result.messageId);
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
          threadId: event.sessionId,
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
        threadId: event.sessionId,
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
