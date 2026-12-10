import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import type { SyncStore, OutboundIntent } from "@codex-feishu/core/store";
import { redactSecretsForFeishu } from "@codex-feishu/core/redaction";

const RECEIPT_KIND = "feishu-message-receipt";

/** Durable handoff before acknowledging Feishu; Codex's existing intent ledger
 * remains responsible for uncertain external operations and duplicate turns. */
export class FeishuMessageInbox {
  readonly #store: SyncStore;
  readonly #deliver: (message: InboundFeishuMessage) => Promise<void>;
  readonly #warn: (message: string) => void;
  readonly #tails = new Map<string, Promise<void>>();
  readonly #scheduled = new Map<string, Promise<void>>();
  readonly #failed = new Set<string>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: { store: SyncStore; deliver(message: InboundFeishuMessage): Promise<void>; warn(message: string): void }) {
    this.#store = options.store;
    this.#deliver = options.deliver;
    this.#warn = options.warn;
  }

  start(): void {
    this.#recover();
    this.#timer = setInterval(() => this.#recover(), 5_000);
    this.#timer.unref();
  }

  accept(message: InboundFeishuMessage): void {
    if (this.#closed) throw new Error("Feishu inbox is closed");
    const receipt = this.#store.recordOutboundIntent({
      idempotencyKey: `feishu-receipt:${message.messageId}`, kind: RECEIPT_KIND, payload: message,
    });
    if (receipt.state === "pending") this.#recover();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    await Promise.allSettled([...this.#scheduled.values()]);
  }

  #recover(): void {
    for (const receipt of this.#store.findPendingOutboundIntents(RECEIPT_KIND)) this.#schedule(receipt);
  }

  #schedule(receipt: OutboundIntent): void {
    if (this.#scheduled.has(receipt.idempotencyKey)) return;
    // This payload was normalized/admitted at the channel boundary before its
    // synchronous SQLite commit, not supplied by an arbitrary external caller.
    const message = receipt.payload as InboundFeishuMessage;
    const previous = this.#tails.get(message.chatId) ?? Promise.resolve();
    const work = previous.then(async () => {
      await this.#deliver(message);
      this.#store.completeOutboundIntent(receipt.idempotencyKey);
      this.#failed.delete(receipt.idempotencyKey);
    });
    this.#tails.set(message.chatId, work);
    this.#scheduled.set(receipt.idempotencyKey, work);
    void work.catch((error: unknown) => {
      if (!this.#failed.has(receipt.idempotencyKey)) {
        this.#failed.add(receipt.idempotencyKey);
        const reason = error instanceof Error ? error.message : "unknown error";
        this.#warn(`Feishu received message processing failed; durable receipt retained for recovery: ${redactSecretsForFeishu(reason)}`);
      }
    })
      .finally(() => {
        this.#scheduled.delete(receipt.idempotencyKey);
        if (this.#tails.get(message.chatId) === work) this.#tails.delete(message.chatId);
      });
  }
}
