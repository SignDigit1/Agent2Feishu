import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

import type { SyncStore } from "@codex-feishu/core/store";
import {
  renderTaskSettingsCard,
  STANDARD_SERVICE_TIER_OPTION,
  type ApprovalCard,
  type TaskSettingsModelOption,
} from "@codex-feishu/feishu/cards/approval-card";

interface ModelEntry extends TaskSettingsModelOption {
  hidden: boolean;
}

interface TaskSettingsCodex {
  listModels(input: {
    cursor: string | null;
    limit: number;
    includeHidden: false;
  }): Promise<{ data: ModelEntry[]; nextCursor: string | null }>;
  readThread(threadId: string, includeTurns: false): Promise<{ thread: { id: string; path: string | null } }>;
}

interface CurrentTaskSettings {
  model: string;
  reasoningEffort: string | null;
  serviceTier: string | null;
}

type TaskSettingsStore = Pick<
  SyncStore,
  | "findActiveThreadByChatId"
  | "findThreadChatMapping"
  | "findOutboundIntent"
  | "findThreadModelPreference"
  | "recordOutboundIntent"
  | "saveThreadModelPreference"
  | "setOutboundIntentResult"
>;

export interface TaskSettingsManagerOptions {
  store: TaskSettingsStore;
  codex: TaskSettingsCodex;
  sendPersistentCard(input: { chatId: string; card: ApprovalCard; idempotencyKey: string }): Promise<{ messageId: string }>;
  messageExists(messageId: string): Promise<boolean>;
  pinCard(input: { chatId: string; messageId: string }): Promise<void>;
  updateCard(input: { messageId: string; card: ApprovalCard }): Promise<void>;
  warn?(message: string): void;
  settingsDebounceMs?: number;
}

export class TaskSettingsManager {
  readonly #store: TaskSettingsStore;
  readonly #codex: TaskSettingsCodex;
  readonly #sendPersistentCard: TaskSettingsManagerOptions["sendPersistentCard"];
  readonly #messageExists: TaskSettingsManagerOptions["messageExists"];
  readonly #pinCard: TaskSettingsManagerOptions["pinCard"];
  readonly #updateCard: TaskSettingsManagerOptions["updateCard"];
  readonly #warn: NonNullable<TaskSettingsManagerOptions["warn"]>;
  readonly #settingsDebounceMs: number;
  readonly #ensuring = new Map<string, Promise<string | null>>();
  readonly #settingsTimers = new Map<string, NodeJS.Timeout>();
  readonly #settingsInflight = new Set<Promise<void>>();
  readonly #pendingSettings = new Map<string, CurrentTaskSettings>();

  constructor(options: TaskSettingsManagerOptions) {
    this.#store = options.store;
    this.#codex = options.codex;
    this.#sendPersistentCard = options.sendPersistentCard;
    this.#messageExists = options.messageExists;
    this.#pinCard = options.pinCard;
    this.#updateCard = options.updateCard;
    this.#warn = options.warn ?? (() => undefined);
    this.#settingsDebounceMs = options.settingsDebounceMs ?? 300;
  }

  async open(input: { chatId: string; eventId: string }): Promise<void> {
    await this.ensureForReply({ chatId: input.chatId });
  }

  ensureForReply(input: { chatId: string }): Promise<string | null> {
    const existing = this.#ensuring.get(input.chatId);
    if (existing !== undefined) return existing;
    const ensuring = this.#ensureForReply(input.chatId).finally(() => {
      if (this.#ensuring.get(input.chatId) === ensuring) this.#ensuring.delete(input.chatId);
    });
    this.#ensuring.set(input.chatId, ensuring);
    return ensuring;
  }

  onSettingsUpdated(input: { threadId: string; model: string; reasoningEffort: string | null; serviceTier: string | null }): void {
    const mapping = this.#store.findThreadChatMapping(input.threadId);
    if (mapping === null || mapping.state !== "active" || input.model.trim() === "") return;
    this.#store.saveThreadModelPreference({
      threadId: input.threadId,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      serviceTier: input.serviceTier,
    });
    this.#pendingSettings.set(input.threadId, {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      serviceTier: input.serviceTier,
    });
    const previous = this.#settingsTimers.get(input.threadId);
    if (previous !== undefined) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.#settingsTimers.delete(input.threadId);
      const settings = this.#pendingSettings.get(input.threadId);
      this.#pendingSettings.delete(input.threadId);
      if (settings === undefined) return;
      const updating = this.#refreshExistingCard(input.threadId, settings).catch((error: unknown) => {
        this.#warn(`Unable to apply the current Codex task settings to Feishu: ${errorMessage(error)}`);
      }).finally(() => {
        this.#settingsInflight.delete(updating);
      });
      this.#settingsInflight.add(updating);
    }, this.#settingsDebounceMs);
    timer.unref?.();
    this.#settingsTimers.set(input.threadId, timer);
  }

  async close(): Promise<void> {
    for (const timer of this.#settingsTimers.values()) clearTimeout(timer);
    this.#settingsTimers.clear();
    this.#pendingSettings.clear();
    await Promise.allSettled([...this.#settingsInflight]);
  }

  async previewModel(input: { chatId: string; messageId: string; model: string }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    const selected = models.find((model) => model.model === input.model);
    if (selected === undefined) return;
    const preference = this.#store.findThreadModelPreference(mapping.threadId);
    const effort = selected.supportedReasoningEfforts.some((option) => option.reasoningEffort === preference?.reasoningEffort)
      ? preference!.reasoningEffort
      : null;
    const serviceTier = selected.serviceTiers.some((tier) => tier.id === preference?.serviceTier)
      ? preference!.serviceTier
      : null;
    await this.#updateCard({
      messageId: input.messageId,
      card: this.#card(models, selected.model, effort, serviceTier),
    });
  }

  async save(input: { chatId: string; messageId: string; model: string; effort: string | null; serviceTier: string | null }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    const selected = models.find((model) => model.model === input.model);
    if (selected === undefined) return;
    const effort = selected.supportedReasoningEfforts.length === 0
      ? null
      : selected.supportedReasoningEfforts.some((option) => option.reasoningEffort === input.effort) ? input.effort : null;
    const requestedStandardTier = input.serviceTier === STANDARD_SERVICE_TIER_OPTION && selected.defaultServiceTier === null;
    const serviceTier = requestedStandardTier
      ? null
      : selected.serviceTiers.length === 0
        ? null
        : selected.serviceTiers.some((tier) => tier.id === input.serviceTier) ? input.serviceTier : null;
    if (selected.supportedReasoningEfforts.length > 0 && effort === null) return;
    if (selected.serviceTiers.length > 0 && serviceTier === null && !requestedStandardTier) return;
    this.#store.saveThreadModelPreference({
      threadId: mapping.threadId,
      model: selected.model,
      reasoningEffort: effort,
      serviceTier,
    });
    await this.#updateCard({
      messageId: input.messageId,
      card: this.#card(models, selected.model, effort, serviceTier, true),
    });
  }

  #card(
    models: TaskSettingsModelOption[],
    model: string | null,
    effort: string | null,
    serviceTier: string | null,
    saved = false,
  ): ApprovalCard {
    return renderTaskSettingsCard({
      currentModel: model,
      currentEffort: effort,
      currentServiceTier: serviceTier,
      models,
      saved,
    });
  }

  async #models(): Promise<TaskSettingsModelOption[]> {
    const models: TaskSettingsModelOption[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const response = await this.#codex.listModels({ cursor, limit: 100, includeHidden: false });
      for (const model of response.data) {
        if (model.hidden || model.model.trim() === "" || seen.has(model.model)) continue;
        seen.add(model.model);
        models.push({
          model: model.model,
          displayName: model.displayName,
          isDefault: model.isDefault,
          supportedReasoningEfforts: model.supportedReasoningEfforts,
          defaultReasoningEffort: model.defaultReasoningEffort,
          serviceTiers: model.serviceTiers,
          defaultServiceTier: model.defaultServiceTier,
        });
      }
      if (response.nextCursor === null || cursors.has(response.nextCursor)) break;
      cursors.add(response.nextCursor);
      cursor = response.nextCursor;
    } while (true);
    return models.sort((left, right) => Number(right.isDefault) - Number(left.isDefault));
  }

  async #ensureForReply(chatId: string): Promise<string | null> {
    const mapping = this.#store.findActiveThreadByChatId(chatId);
    if (mapping === null) return null;
    const models = await this.#models();
    const current = await this.#currentSettings(mapping.threadId);
    const intentKey = `task-settings-card:${createHash("sha256").update(chatId).digest("hex")}`;
    const existingIntent = this.#store.findOutboundIntent(intentKey);
    const existingResult = persistentCardResult(existingIntent?.result);
    if (existingResult !== null) {
      try {
        if (await this.#messageExists(existingResult.messageId)) {
          if (!existingResult.pinned) await this.#tryPin(chatId, existingResult.messageId, intentKey);
          try {
            await this.#updateCard({
              messageId: existingResult.messageId,
              card: this.#card(models, current?.model ?? null, current?.reasoningEffort ?? null, current?.serviceTier ?? null),
            });
          } catch (error) {
            this.#warn(`Unable to refresh the task settings card; reply delivery continues: ${errorMessage(error)}`);
          }
          return existingResult.messageId;
        }
      } catch (error) {
        this.#warn(`Task settings card existence check failed; preserving the existing card reference: ${errorMessage(error)}`);
        return existingResult.messageId;
      }
    }

    if (existingIntent === null) {
      this.#store.recordOutboundIntent({ idempotencyKey: intentKey, kind: "task-settings-card", payload: { chatId } });
    }
    const sent = await this.#sendPersistentCard({
      chatId,
      idempotencyKey: `task-settings:${existingResult?.messageId ?? "initial"}:${intentKey}`,
      card: this.#card(models, current?.model ?? null, current?.reasoningEffort ?? null, current?.serviceTier ?? null),
    });
    this.#store.setOutboundIntentResult(intentKey, { messageId: sent.messageId, pinned: false });
    await this.#tryPin(chatId, sent.messageId, intentKey);
    return sent.messageId;
  }

  async #currentSettings(threadId: string): Promise<CurrentTaskSettings | null> {
    try {
      const response = await this.#codex.readThread(threadId, false);
      if (typeof response.thread.path !== "string" || response.thread.path === "") return null;
      return await readLatestTurnSettings(response.thread.path);
    } catch (error) {
      this.#warn(`Unable to read the current Codex task settings: ${errorMessage(error)}`);
      return null;
    }
  }

  async #refreshExistingCard(threadId: string, current: CurrentTaskSettings): Promise<void> {
    const mapping = this.#store.findThreadChatMapping(threadId);
    if (mapping === null || mapping.state !== "active") return;
    const intentKey = `task-settings-card:${createHash("sha256").update(mapping.chatId).digest("hex")}`;
    const existing = persistentCardResult(this.#store.findOutboundIntent(intentKey)?.result);
    if (existing === null) return;
    await this.#updateCard({
      messageId: existing.messageId,
      card: this.#card(await this.#models(), current.model, current.reasoningEffort, current.serviceTier),
    });
  }

  async #tryPin(chatId: string, messageId: string, intentKey: string): Promise<void> {
    try {
      await this.#pinCard({ chatId, messageId });
      this.#store.setOutboundIntentResult(intentKey, { messageId, pinned: true });
    } catch (error) {
      this.#warn(`Unable to pin the task settings card; reply delivery continues: ${errorMessage(error)}`);
    }
  }
}

function persistentCardResult(value: unknown): { messageId: string; pinned: boolean } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const result = value as { messageId?: unknown; pinned?: unknown };
  return typeof result.messageId === "string" && result.messageId.length > 0
    ? { messageId: result.messageId, pinned: result.pinned === true }
    : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

const MAX_ROLLOUT_TAIL_BYTES = 8 * 1024 * 1024;

async function readLatestTurnSettings(filePath: string): Promise<CurrentTaskSettings | null> {
  const file = await open(filePath, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, MAX_ROLLOUT_TAIL_BYTES);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const settings = turnContextSettings(value);
      if (settings !== null) return settings;
    }
    return null;
  } finally {
    await file.close();
  }
}

function turnContextSettings(value: unknown): CurrentTaskSettings | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as { type?: unknown; payload?: unknown };
  if (record.type !== "turn_context" || typeof record.payload !== "object" || record.payload === null || Array.isArray(record.payload)) return null;
  const payload = record.payload as {
    model?: unknown;
    effort?: unknown;
    service_tier?: unknown;
    collaboration_mode?: unknown;
  };
  if (typeof payload.model !== "string" || payload.model.trim() === "") return null;
  const collaborationSettings = typeof payload.collaboration_mode === "object" && payload.collaboration_mode !== null && !Array.isArray(payload.collaboration_mode)
    ? (payload.collaboration_mode as { settings?: unknown }).settings
    : null;
  const collaborationEffort = typeof collaborationSettings === "object" && collaborationSettings !== null && !Array.isArray(collaborationSettings)
    ? (collaborationSettings as { reasoning_effort?: unknown }).reasoning_effort
    : null;
  const effort = typeof payload.effort === "string"
    ? payload.effort
    : typeof collaborationEffort === "string" ? collaborationEffort : null;
  return {
    model: payload.model,
    reasoningEffort: effort,
    serviceTier: typeof payload.service_tier === "string" ? payload.service_tier : null,
  };
}
