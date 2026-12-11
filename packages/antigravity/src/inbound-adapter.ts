import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import type { AntigravityConversation, AntigravityConversationClient } from "./conversation-service.js";
import { FEISHU_RELAYED_MESSAGE_PREFIX, FEISHU_RELAY_PROMPT_PREFIX } from "./hook-event.js";
import { buildContinuationSummary, defaultAntigravityTranscriptPath } from "./transcript.js";

export type AntigravityInboundUserInput =
  | { type: "text"; text: string; text_elements?: [] }
  | { type: "localImage"; path: string };

export interface ConversationChainedEvent {
  previousConversationId: string;
  newConversationId: string;
  conversationGroupId: string;
  projectId: string | null;
  title: string | null;
}

export interface AntigravityInboundAdapterOptions {
  client: Pick<
    AntigravityConversationClient,
    "getConversation" | "createConversation" | "updateConversation"
  > &
    Partial<Pick<AntigravityConversationClient, "deleteConversation">>;
  homeDirectory?: string;
  defaultCwd?: string;
  defaultModel?: string;
  /**
   * Model used for the temporary relay conversation (defaults to `"flash_lite"`).
   * Workaround until Antigravity exposes a native `SendMessage` RPC on `ConversationService`.
   */
  relayModel?: string;
  /** Poll interval in ms before deleting the finished relay conversation (default 1500ms). */
  relayPollIntervalMs?: number;
  /** Max wait time in ms before force-deleting the relay conversation (default 30000ms). */
  relayCleanupTimeoutMs?: number;
  resolveTranscriptPath?: (conversationId: string) => string;
  /**
   * Optional fallback lookup: when the currently bound desktop conversation was
   * deleted by the user, returns previous conversation IDs from the same Feishu
   * group (newest first) so the adapter can fall back to the original surviving
   * conversation's project, title, group, and transcript context.
   */
  findFallbackConversations?: (deletedConversationId: string) => Promise<string[]> | string[];
  /**
   * Called when the Feishu group needs to be re-bound to a different desktop
   * conversation (e.g. fallback after the original desktop conversation was deleted).
   */
  onConversationChained?: (event: ConversationChainedEvent) => Promise<void> | void;
  /**
   * Optional lifecycle hooks for temporary relay conversations so the bridge can
   * suppress any stray hook events while a relay is alive.
   */
  onRelayLifecycle?: (event: { type: "created" | "deleted"; relayConversationId: string }) => void;
  /**
   * Optional future extension point: once Antigravity exposes a native
   * `SendMessage` / `ContinueConversation` RPC (or via Plugin Sidecar `agentapi send-message --as-user`),
   * provide it here to deliver directly in-place.
   */
  continueConversation?: (input: {
    conversationId: string;
    promptText: string;
  }) => Promise<{ turnId: string }>;
  /**
   * When true (with `continueConversation` configured), `readThread` reports `"idle"`
   * so `InboundRunner` always delivers via `agentapi send-message --as-user` directly
   * into Antigravity's native user-message queue (even while a turn is running),
   * ensuring every Feishu message appears as a visible desktop user bubble.
   */
  preferDirectDelivery?: boolean;
}

function mapRunState(runState: string | undefined): "idle" | "active" {
  if (runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING") {
    return "active";
  }
  return "idle";
}

function flattenInboundInput(inputs: AntigravityInboundUserInput[]): string {
  const parts: string[] = [];
  for (const item of inputs) {
    if (item.type === "text" && item.text.trim().length > 0) {
      parts.push(item.text.trim());
    } else if (item.type === "localImage") {
      parts.push(`请查看本地图片附件：${item.path}`);
    }
  }
  return parts.join("\n\n");
}

function continuationTitle(previous: AntigravityConversation): string | undefined {
  const base = previous.annotations?.title?.trim() || previous.state?.summary?.trim();
  if (!base) return undefined;
  return base;
}

/**
 * 当前妥协方案（Workaround）：
 * Antigravity 的 `ConversationService` 暂未提供直接向空闲桌面会话追加用户消息的
 * `SendMessage` / `ContinueConversation` RPC。为避免每次飞书回复都在桌面侧边栏
 * 留下新的接续会话，这里先起一个极轻量的 `flash_lite` 临时中转会话，让它调用
 * `send_message` 将消息投递给原会话触发原地唤醒，随后由桥接自动 `DeleteConversation` 销毁。
 * 待官方开放直接续发消息接口后，可直接通过 `continueConversation` 替换本妥协方案。
 */
export function composeRelayPrompt(targetConversationId: string, userPrompt: string): string {
  return [
    FEISHU_RELAY_PROMPT_PREFIX,
    `请立刻调用 send_message 工具，将下方飞书用户消息转发给原会话。不要修改会话标题，不要调用其他任何工具，发送完成后直接回复 DONE。`,
    `Recipient: ${targetConversationId}`,
    `Message:`,
    `${FEISHU_RELAYED_MESSAGE_PREFIX} ${userPrompt}`,
  ].join("\n");
}

function composeChainedPrompt(previousConversationId: string, summary: string | null, userPrompt: string): string {
  if (!summary) return userPrompt;
  return [
    `[飞书续接桌面会话 ${previousConversationId} 的近期上下文]`,
    summary,
    "",
    "[本次飞书新指令]",
    userPrompt,
  ].join("\n");
}

/**
 * Implements the `InboundCodexFacade` contract expected by `InboundRunner`
 * using Antigravity's documented `ConversationService` + `transcript.jsonl`.
 *
 * When a Feishu message arrives for an idle desktop conversation:
 * 1. If `continueConversation` is configured (future native RPC), calls it in-place.
 * 2. Otherwise (current compromise workaround), if the original desktop conversation
 *    still exists, spawns a short-lived `flash_lite` relay conversation that forwards
 *    the prompt via `send_message` to wake the original conversation in-place, then
 *    automatically deletes the relay conversation once it returns to `RUN_STATE_IDLE`.
 * 3. Only if the original desktop conversation (and all fallbacks) were deleted by
 *    the user does it fall back to creating a fresh desktop conversation.
 */
export class AntigravityInboundAdapter {
  readonly #client: AntigravityInboundAdapterOptions["client"];
  readonly #defaultCwd: string;
  readonly #defaultModel: string | undefined;
  readonly #relayModel: string;
  readonly #relayPollIntervalMs: number;
  readonly #relayCleanupTimeoutMs: number;
  readonly #resolveTranscriptPath: (conversationId: string) => string;
  readonly #findFallbackConversations: AntigravityInboundAdapterOptions["findFallbackConversations"];
  readonly #onConversationChained: AntigravityInboundAdapterOptions["onConversationChained"];
  readonly #onRelayLifecycle: AntigravityInboundAdapterOptions["onRelayLifecycle"];
  readonly #continueConversation: AntigravityInboundAdapterOptions["continueConversation"];
  readonly #preferDirectDelivery: boolean;
  readonly #pendingCleanupTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: AntigravityInboundAdapterOptions) {
    const home = options.homeDirectory ?? homedir();
    this.#client = options.client;
    this.#defaultCwd = options.defaultCwd ?? home;
    this.#defaultModel = options.defaultModel;
    this.#relayModel = options.relayModel ?? "flash_lite";
    this.#relayPollIntervalMs = options.relayPollIntervalMs ?? 1_500;
    this.#relayCleanupTimeoutMs = options.relayCleanupTimeoutMs ?? 30_000;
    this.#resolveTranscriptPath =
      options.resolveTranscriptPath ?? ((id) => defaultAntigravityTranscriptPath(id, home));
    this.#findFallbackConversations = options.findFallbackConversations;
    this.#onConversationChained = options.onConversationChained;
    this.#onRelayLifecycle = options.onRelayLifecycle;
    this.#continueConversation = options.continueConversation;
    this.#preferDirectDelivery = Boolean(options.preferDirectDelivery && options.continueConversation);
  }

  close(): void {
    for (const timer of this.#pendingCleanupTimers) {
      clearTimeout(timer);
    }
    this.#pendingCleanupTimers.clear();
  }

  async readThread(threadId: string): Promise<{
    thread: { id: string; cwd: string; status: { type: "idle" | "active" } };
  }> {
    try {
      const conv = await this.#client.getConversation(threadId);
      return {
        thread: {
          id: conv.id,
          cwd: this.#defaultCwd,
          status: { type: this.#preferDirectDelivery ? "idle" : mapRunState(conv.state?.runState) },
        },
      };
    } catch {
      // If the user deleted the bound desktop conversation, treat it as idle so
      // `startTurn` can transparently create a fresh desktop conversation for this Feishu group.
      return {
        thread: {
          id: threadId,
          cwd: this.#defaultCwd,
          status: { type: "idle" },
        },
      };
    }
  }

  async resumeThread(input: { threadId: string }): Promise<{
    thread: { id: string; cwd: string; status: { type: "idle" | "active" } };
  }> {
    return this.readThread(input.threadId);
  }

  async startTurn(input: {
    threadId: string;
    clientUserMessageId: string;
    input: AntigravityInboundUserInput[];
    cwd: string;
    model?: string;
  }): Promise<{ turn: { id: string; status?: string } }> {
    const userPrompt = flattenInboundInput(input.input);
    if (userPrompt.length === 0) {
      throw Object.assign(new Error("Cannot start Antigravity turn with empty input"), { code: -32602 });
    }

    let target = await this.#client.getConversation(input.threadId).catch(() => null);
    if (target === null && this.#findFallbackConversations) {
      const candidates = await this.#findFallbackConversations(input.threadId);
      for (const candidateId of candidates) {
        const found = await this.#client.getConversation(candidateId).catch(() => null);
        if (found !== null) {
          target = found;
          break;
        }
      }
    }

    if (target !== null) {
      if (target.id !== input.threadId) {
        const title = continuationTitle(target);
        const existingGroupId = target.annotations?.conversationGroupId?.trim();
        await this.#onConversationChained?.({
          previousConversationId: input.threadId,
          newConversationId: target.id,
          conversationGroupId:
            existingGroupId && existingGroupId.length > 0 ? existingGroupId : `feishu-chain-${target.id}`,
          projectId: target.metadata?.projectId ?? null,
          title: title ?? null,
        });
      }

      // Primary official path: send directly to the idle desktop conversation via
      // the Antigravity-managed plugin sidecar (`agentapi send-message`).
      if (this.#continueConversation) {
        try {
          const result = await this.#continueConversation({
            conversationId: target.id,
            promptText: userPrompt,
          });
          return { turn: { id: result.turnId, status: "inProgress" } };
        } catch {
          // Sidecar unavailable (e.g. not enabled yet); fall back to the relay workaround below.
        }
      }

      // Fallback workaround: wake the surviving idle desktop conversation in-place
      // via a short-lived `flash_lite` relay calling `send_message`, then auto-delete it.
      const projectId = target.metadata?.projectId;
      const relay = await this.#client.createConversation({
        ...(projectId && projectId !== "outside-of-project" ? { projectId } : {}),
        title: "Feishu Relay",
        model: this.#relayModel,
        tags: ["antigravity-feishu-relay"],
        prompt: [{ text: composeRelayPrompt(target.id, userPrompt) }],
      });
      this.#onRelayLifecycle?.({ type: "created", relayConversationId: relay.id });
      this.#scheduleRelayCleanup(relay.id);

      return {
        turn: {
          id: `ag-relay-${relay.id}-${randomUUID().slice(0, 8)}`,
          status: "inProgress",
        },
      };
    }

    // Fallback when every desktop conversation bound to this Feishu group was deleted:
    // create a fresh standalone desktop conversation and re-bind the Feishu group to it.
    const conversationGroupId = `feishu-chain-${input.threadId}`;
    const promptText = composeChainedPrompt(input.threadId, null, userPrompt);

    const created = await this.#client.createConversation({
      ...(input.model ?? this.#defaultModel ? { model: input.model ?? this.#defaultModel } : {}),
      tags: ["feishu-sync", `feishu-parent:${input.threadId}`],
      prompt: [{ text: promptText }],
    });

    await this.#client
      .updateConversation({
        conversationId: created.id,
        annotations: { conversationGroupId },
      })
      .catch(() => undefined);

    await this.#onConversationChained?.({
      previousConversationId: input.threadId,
      newConversationId: created.id,
      conversationGroupId,
      projectId: null,
      title: null,
    });

    return {
      turn: {
        id: `ag-chain-${created.id}-${randomUUID().slice(0, 8)}`,
        status: "inProgress",
      },
    };
  }

  #scheduleRelayCleanup(relayConversationId: string): void {
    const deleteConversation = this.#client.deleteConversation?.bind(this.#client);
    if (!deleteConversation) return;

    const deadline = Date.now() + this.#relayCleanupTimeoutMs;
    const poll = () => {
      const timer = setTimeout(async () => {
        this.#pendingCleanupTimers.delete(timer);
        try {
          const conv = await this.#client.getConversation(relayConversationId);
          if (conv.state?.runState !== "RUN_STATE_IDLE" && Date.now() < deadline) {
            poll();
            return;
          }
        } catch {
          // Already deleted or unreachable; attempt cleanup once below.
        }
        await deleteConversation(relayConversationId).catch(() => undefined);
        this.#onRelayLifecycle?.({ type: "deleted", relayConversationId });
      }, this.#relayPollIntervalMs);
      timer.unref?.();
      this.#pendingCleanupTimers.add(timer);
    };

    poll();
  }

  async interruptTurn(_threadId: string, _turnId: string): Promise<{ supported: false }> {
    return { supported: false };
  }
}
