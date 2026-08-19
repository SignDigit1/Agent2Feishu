import type { SyncStore } from "@codex-feishu/core/store";
import {
  renderTaskSettingsCard,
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
}

type TaskSettingsStore = Pick<
  SyncStore,
  "findActiveThreadByChatId" | "findThreadModelPreference" | "saveThreadModelPreference"
>;

export interface TaskSettingsManagerOptions {
  store: TaskSettingsStore;
  codex: TaskSettingsCodex;
  sendCard(input: { chatId: string; card: ApprovalCard; idempotencyKey: string }): Promise<void>;
  updateCard(input: { messageId: string; card: ApprovalCard }): Promise<void>;
}

export class TaskSettingsManager {
  readonly #store: TaskSettingsStore;
  readonly #codex: TaskSettingsCodex;
  readonly #sendCard: TaskSettingsManagerOptions["sendCard"];
  readonly #updateCard: TaskSettingsManagerOptions["updateCard"];

  constructor(options: TaskSettingsManagerOptions) {
    this.#store = options.store;
    this.#codex = options.codex;
    this.#sendCard = options.sendCard;
    this.#updateCard = options.updateCard;
  }

  async open(input: { chatId: string; eventId: string }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    const preference = this.#store.findThreadModelPreference(mapping.threadId);
    await this.#sendCard({
      chatId: input.chatId,
      idempotencyKey: `task-settings:${input.eventId}`,
      card: this.#card(models, preference?.model ?? null, preference?.reasoningEffort ?? null, preference?.serviceTier ?? null),
    });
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
    const serviceTier = selected.serviceTiers.length === 0
      ? null
      : selected.serviceTiers.some((tier) => tier.id === input.serviceTier) ? input.serviceTier : null;
    if (selected.supportedReasoningEfforts.length > 0 && effort === null) return;
    if (selected.serviceTiers.length > 0 && serviceTier === null) return;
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
}
