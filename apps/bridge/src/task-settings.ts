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
}

export class TaskSettingsManager {
  readonly #store: TaskSettingsStore;
  readonly #codex: TaskSettingsCodex;
  readonly #sendCard: TaskSettingsManagerOptions["sendCard"];

  constructor(options: TaskSettingsManagerOptions) {
    this.#store = options.store;
    this.#codex = options.codex;
    this.#sendCard = options.sendCard;
  }

  async open(input: { chatId: string; eventId: string }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    await this.#render(input, mapping.threadId, models);
  }

  async selectModel(input: { chatId: string; eventId: string; model: string }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    const selected = models.find((model) => model.model === input.model);
    if (selected === undefined) return;
    const current = this.#store.findThreadModelPreference(mapping.threadId);
    this.#store.saveThreadModelPreference({
      threadId: mapping.threadId,
      model: input.model,
      reasoningEffort: selected.supportedReasoningEfforts.some((option) => option.reasoningEffort === current?.reasoningEffort) ? current!.reasoningEffort : null,
      serviceTier: selected.serviceTiers.some((tier) => tier.id === current?.serviceTier) ? current!.serviceTier : null,
    });
    await this.#render(input, mapping.threadId, models);
  }

  async selectEffort(input: { chatId: string; eventId: string; effort: string }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    const current = this.#currentModel(mapping.threadId, models);
    if (current === undefined || !current.model.supportedReasoningEfforts.some((option) => option.reasoningEffort === input.effort)) return;
    this.#store.saveThreadModelPreference({
      threadId: mapping.threadId,
      model: current.model.model,
      reasoningEffort: input.effort,
      serviceTier: current.preference?.serviceTier ?? null,
    });
    await this.#render(input, mapping.threadId, models);
  }

  async selectServiceTier(input: { chatId: string; eventId: string; serviceTier: string }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    const current = this.#currentModel(mapping.threadId, models);
    if (current === undefined || !current.model.serviceTiers.some((tier) => tier.id === input.serviceTier)) return;
    this.#store.saveThreadModelPreference({
      threadId: mapping.threadId,
      model: current.model.model,
      reasoningEffort: current.preference?.reasoningEffort ?? null,
      serviceTier: input.serviceTier,
    });
    await this.#render(input, mapping.threadId, models);
  }

  async #render(input: { chatId: string; eventId: string }, threadId: string, models: TaskSettingsModelOption[]): Promise<void> {
    const preference = this.#store.findThreadModelPreference(threadId);
    await this.#sendCard({
      chatId: input.chatId,
      idempotencyKey: `task-settings:${input.eventId}`,
      card: renderTaskSettingsCard({
        currentModel: preference?.model ?? null,
        currentEffort: preference?.reasoningEffort ?? null,
        currentServiceTier: preference?.serviceTier ?? null,
        models,
      }),
    });
  }

  #currentModel(threadId: string, models: TaskSettingsModelOption[]): { model: TaskSettingsModelOption; preference: ReturnType<TaskSettingsStore["findThreadModelPreference"]> } | undefined {
    const preference = this.#store.findThreadModelPreference(threadId);
    const model = models.find((candidate) => candidate.model === preference?.model) ?? models.find((candidate) => candidate.isDefault) ?? models[0];
    return model === undefined ? undefined : { model, preference };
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
