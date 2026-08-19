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
    const currentModel = this.#store.findThreadModelPreference(mapping.threadId)?.model ?? null;
    await this.#sendCard({
      chatId: input.chatId,
      idempotencyKey: `task-settings:${input.eventId}`,
      card: renderTaskSettingsCard({ currentModel, models }),
    });
  }

  async selectModel(input: { chatId: string; eventId: string; model: string }): Promise<void> {
    const mapping = this.#store.findActiveThreadByChatId(input.chatId);
    if (mapping === null) return;
    const models = await this.#models();
    if (!models.some((model) => model.model === input.model)) return;
    this.#store.saveThreadModelPreference({ threadId: mapping.threadId, model: input.model });
    await this.#sendCard({
      chatId: input.chatId,
      idempotencyKey: `task-settings:${input.eventId}`,
      card: renderTaskSettingsCard({ currentModel: input.model, models }),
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
        models.push({ model: model.model, displayName: model.displayName, isDefault: model.isDefault });
      }
      if (response.nextCursor === null || cursors.has(response.nextCursor)) break;
      cursors.add(response.nextCursor);
      cursor = response.nextCursor;
    } while (true);
    return models.sort((left, right) => Number(right.isDefault) - Number(left.isDefault));
  }
}
