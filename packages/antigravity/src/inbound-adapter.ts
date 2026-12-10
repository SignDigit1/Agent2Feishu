import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import type { AntigravityConversation, AntigravityConversationClient } from "./conversation-service.js";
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
  >;
  homeDirectory?: string;
  defaultCwd?: string;
  defaultModel?: string;
  resolveTranscriptPath?: (conversationId: string) => string;
  /**
   * Optional fallback lookup: when the currently bound desktop conversation was
   * deleted by the user, returns previous conversation IDs from the same Feishu
   * group (newest first) so the adapter can fall back to the original surviving
   * conversation's project, title, group, and transcript context.
   */
  findFallbackConversations?: (deletedConversationId: string) => Promise<string[]> | string[];
  /**
   * Called when an idle desktop conversation is woken by creating a chained
   * follow-up conversation in the same project and `conversationGroupId`.
   * The bridge uses this to re-bind the Feishu chat to the new active conversation.
   */
  onConversationChained?: (event: ConversationChainedEvent) => Promise<void> | void;
  /**
   * Optional future extension point: if Antigravity exposes a native
   * `SendMessage` / `ContinueConversation` RPC later, provide it here to wake
   * an idle conversation in-place without creating a chained follow-up.
   */
  continueConversation?: (input: {
    conversationId: string;
    promptText: string;
  }) => Promise<{ turnId: string }>;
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
 * 2. Otherwise, reads recent transcript context, creates a chained desktop
 *    conversation in the same `projectId`, places both in the same
 *    `conversationGroupId`, and notifies `onConversationChained` so the Feishu
 *    group transparently continues on the new active desktop conversation.
 */
export class AntigravityInboundAdapter {
  readonly #client: AntigravityInboundAdapterOptions["client"];
  readonly #defaultCwd: string;
  readonly #defaultModel: string | undefined;
  readonly #resolveTranscriptPath: (conversationId: string) => string;
  readonly #findFallbackConversations: AntigravityInboundAdapterOptions["findFallbackConversations"];
  readonly #onConversationChained: AntigravityInboundAdapterOptions["onConversationChained"];
  readonly #continueConversation: AntigravityInboundAdapterOptions["continueConversation"];

  constructor(options: AntigravityInboundAdapterOptions) {
    const home = options.homeDirectory ?? homedir();
    this.#client = options.client;
    this.#defaultCwd = options.defaultCwd ?? home;
    this.#defaultModel = options.defaultModel;
    this.#resolveTranscriptPath =
      options.resolveTranscriptPath ?? ((id) => defaultAntigravityTranscriptPath(id, home));
    this.#findFallbackConversations = options.findFallbackConversations;
    this.#onConversationChained = options.onConversationChained;
    this.#continueConversation = options.continueConversation;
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
          status: { type: mapRunState(conv.state?.runState) },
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

    if (this.#continueConversation) {
      const result = await this.#continueConversation({
        conversationId: input.threadId,
        promptText: userPrompt,
      });
      return { turn: { id: result.turnId, status: "inProgress" } };
    }

    let previous = await this.#client.getConversation(input.threadId).catch(() => null);
    let sourceConversationId = input.threadId;
    if (previous === null && this.#findFallbackConversations) {
      const candidates = await this.#findFallbackConversations(input.threadId);
      for (const candidateId of candidates) {
        const found = await this.#client.getConversation(candidateId).catch(() => null);
        if (found !== null) {
          previous = found;
          sourceConversationId = found.id;
          break;
        }
      }
    }
    const projectId = previous?.metadata?.projectId;
    const title = previous ? continuationTitle(previous) : undefined;
    const existingGroupId = previous?.annotations?.conversationGroupId?.trim();
    const conversationGroupId =
      existingGroupId && existingGroupId.length > 0 ? existingGroupId : `feishu-chain-${sourceConversationId}`;

    const transcriptPath = this.#resolveTranscriptPath(sourceConversationId);
    const summary = previous ? await buildContinuationSummary(transcriptPath).catch(() => null) : null;
    const promptText = composeChainedPrompt(sourceConversationId, summary, userPrompt);

    const created = await this.#client.createConversation({
      ...(projectId ? { projectId } : {}),
      ...(title ? { title } : {}),
      ...(input.model ?? this.#defaultModel ? { model: input.model ?? this.#defaultModel } : {}),
      tags: ["feishu-sync", `feishu-parent:${input.threadId}`],
      prompt: [{ text: promptText }],
    });

    // Keep both the previous (if still present) and chained conversations grouped in the desktop sidebar.
    if (previous && !existingGroupId) {
      await this.#client
        .updateConversation({
          conversationId: previous.id,
          annotations: { conversationGroupId },
        })
        .catch(() => undefined);
    }
    await this.#client
      .updateConversation({
        conversationId: created.id,
        annotations: {
          conversationGroupId,
          ...(title ? { title } : {}),
        },
      })
      .catch(() => undefined);

    await this.#onConversationChained?.({
      previousConversationId: input.threadId,
      newConversationId: created.id,
      conversationGroupId,
      projectId: projectId ?? null,
      title: title ?? null,
    });

    return {
      turn: {
        id: `ag-chain-${created.id}-${randomUUID().slice(0, 8)}`,
        status: "inProgress",
      },
    };
  }

  async interruptTurn(_threadId: string, _turnId: string): Promise<{ supported: false }> {
    return { supported: false };
  }
}
