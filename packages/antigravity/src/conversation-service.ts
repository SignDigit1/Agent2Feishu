import { readFile } from "node:fs/promises";
import { homedir } from "node:os";

import {
  defaultAntigravityTranscriptPath,
  extractTurnsFromTranscript,
  type ParsedTranscriptTurn,
} from "./transcript.js";

export type AntigravityRunState = "RUN_STATE_IDLE" | "RUN_STATE_RUNNING" | "RUN_STATE_CANCELLING" | string;

export interface AntigravityConversationMetadata {
  createTime?: string;
  projectId?: string;
  environmentId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  tags?: string[];
}

export interface AntigravityConversationAnnotations {
  title?: string;
  tags?: string[];
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  conversationGroupId?: string;
}

export interface AntigravityConversationState {
  summary?: string;
  runState?: AntigravityRunState;
  updateTime?: string;
}

export interface AntigravityConversation {
  id: string;
  metadata?: AntigravityConversationMetadata;
  annotations?: AntigravityConversationAnnotations;
  state?: AntigravityConversationState;
}

export interface CreateConversationRequest {
  projectId?: string;
  environmentId?: string;
  title?: string;
  tags?: string[];
  model?: string;
  prompt?: Array<{ text: string }>;
}

export interface ListConversationsRequest {
  pageSize?: number;
  pageToken?: string;
  projectId?: string;
  parentConversationId?: string;
  tags?: string[];
  includeArchived?: boolean;
}

export interface UpdateConversationRequest {
  conversationId: string;
  annotations: Partial<AntigravityConversationAnnotations>;
}

export interface AntigravityEndpoint {
  lsAddress: string;
  csrfToken: string;
}

export interface ConversationServiceClientOptions {
  endpoint?: AntigravityEndpoint;
  resolveEndpoint?: () => Promise<AntigravityEndpoint | null> | AntigravityEndpoint | null;
  fetchImpl?: typeof fetch;
  homeDirectory?: string;
  defaultCwd?: string;
  resolveTranscriptPath?: (conversationId: string) => string;
}

export interface DesktopCompatibleTurn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  startedAt?: number | null;
  completedAt: number | null;
  items: Array<
    | { type: "agentMessage"; text: string; phase: "commentary" | "final_answer" | null }
    | { type: "userMessage"; id?: string; clientId?: string | null; content: Array<{ type: "text"; text: string }> }
  >;
}

export interface DesktopCompatibleThread {
  id: string;
  cwd: string;
  projectName?: string | null;
  name: string | null;
  preview: string;
  source: "antigravity";
  updatedAt?: number;
  turns?: DesktopCompatibleTurn[];
  path?: string | null;
}

export async function readEndpointFile(filePath: string): Promise<AntigravityEndpoint | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.lsAddress === "string" &&
      record.lsAddress.trim().length > 0 &&
      typeof record.csrfToken === "string" &&
      record.csrfToken.trim().length > 0
    ) {
      return {
        lsAddress: record.lsAddress.trim(),
        csrfToken: record.csrfToken.trim(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function endpointFromEnvironment(env: NodeJS.ProcessEnv = process.env): AntigravityEndpoint | null {
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) return null;
  return { lsAddress, csrfToken };
}

function toEpochSeconds(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function toDesktopTurns(turns: ParsedTranscriptTurn[]): DesktopCompatibleTurn[] {
  return turns.map((turn) => {
    const items: DesktopCompatibleTurn["items"] = [];
    if (turn.userText) {
      items.push({
        type: "userMessage",
        id: `${turn.id}:user`,
        content: [{ type: "text", text: turn.userText }],
      });
    }
    if (turn.assistantText) {
      items.push({
        type: "agentMessage",
        text: turn.assistantText,
        phase: "final_answer",
      });
    }
    return {
      id: turn.id,
      status: turn.status,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      items,
    };
  });
}

export class AntigravityConversationClient {
  readonly #staticEndpoint: AntigravityEndpoint | undefined;
  readonly #resolveEndpoint: (() => Promise<AntigravityEndpoint | null> | AntigravityEndpoint | null) | undefined;
  readonly #fetch: typeof fetch;
  readonly #homeDirectory: string;
  readonly #defaultCwd: string;
  readonly #resolveTranscriptPath: (conversationId: string) => string;

  constructor(options: ConversationServiceClientOptions = {}) {
    this.#staticEndpoint = options.endpoint;
    this.#resolveEndpoint = options.resolveEndpoint;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#homeDirectory = options.homeDirectory ?? homedir();
    this.#defaultCwd = options.defaultCwd ?? this.#homeDirectory;
    this.#resolveTranscriptPath =
      options.resolveTranscriptPath ??
      ((conversationId) => defaultAntigravityTranscriptPath(conversationId, this.#homeDirectory));
  }

  async #endpoint(): Promise<AntigravityEndpoint> {
    if (this.#staticEndpoint) return this.#staticEndpoint;
    if (this.#resolveEndpoint) {
      const resolved = await this.#resolveEndpoint();
      if (resolved) return resolved;
    }
    const fromEnv = endpointFromEnvironment();
    if (fromEnv) return fromEnv;
    throw new Error("Antigravity Language Server endpoint is not available (missing ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)");
  }

  async #rpc<TResponse>(method: string, body: Record<string, unknown>): Promise<TResponse> {
    const endpoint = await this.#endpoint();
    const url = `http://${endpoint.lsAddress}/product.v1.ConversationService/${method}`;
    const response = await this.#fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": endpoint.csrfToken,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      const error = new Error(`ConversationService.${method} failed (${response.status}): ${detail}`);
      (error as Error & { status?: number }).status = response.status;
      throw error;
    }
    return (await response.json()) as TResponse;
  }

  async createConversation(request: CreateConversationRequest): Promise<AntigravityConversation> {
    const result = await this.#rpc<{ conversation: AntigravityConversation }>(
      "CreateConversation",
      request as Record<string, unknown>,
    );
    return result.conversation;
  }

  async getConversation(conversationId: string): Promise<AntigravityConversation> {
    return this.#rpc<AntigravityConversation>("GetConversation", { conversationId });
  }

  async listConversations(
    request: ListConversationsRequest = {},
  ): Promise<{ conversations: AntigravityConversation[]; nextPageToken: string | null }> {
    const result = await this.#rpc<{ conversations?: AntigravityConversation[]; nextPageToken?: string }>(
      "ListConversations",
      request as Record<string, unknown>,
    );
    return {
      conversations: result.conversations ?? [],
      nextPageToken: result.nextPageToken && result.nextPageToken.length > 0 ? result.nextPageToken : null,
    };
  }

  async updateConversation(request: UpdateConversationRequest): Promise<AntigravityConversation> {
    return this.#rpc<AntigravityConversation>("UpdateConversation", request as unknown as Record<string, unknown>);
  }

  async deleteConversation(conversationId: string): Promise<void> {
    await this.#rpc<Record<string, unknown>>("DeleteConversation", { conversationId });
  }

  /**
   * Implements `DesktopThreadReader.readThread` for `DesktopOutboundOrchestrator`.
   */
  async readThread(conversationId: string, includeTurns = false): Promise<{ thread: DesktopCompatibleThread }> {
    const conversation = await this.getConversation(conversationId);
    const transcriptPath = this.#resolveTranscriptPath(conversationId);
    const turns = includeTurns ? toDesktopTurns(await extractTurnsFromTranscript(transcriptPath)) : undefined;
    const title = conversation.annotations?.title?.trim() || conversation.state?.summary?.trim() || null;
    const preview = conversation.state?.summary?.trim() || title || conversationId;
    const updatedAt = toEpochSeconds(conversation.state?.updateTime ?? conversation.metadata?.createTime);

    return {
      thread: {
        id: conversation.id,
        cwd: this.#defaultCwd,
        projectName: conversation.metadata?.projectId ?? null,
        name: title,
        preview,
        source: "antigravity",
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(turns !== undefined ? { turns } : {}),
        path: transcriptPath,
      },
    };
  }

  /**
   * Implements `DesktopThreadReader.listThreads` for `DesktopOutboundOrchestrator`.
   */
  async listThreads(input: {
    archived: boolean;
    cursor?: string | null;
    limit?: number;
  }): Promise<{ data: DesktopCompatibleThread[]; nextCursor: string | null }> {
    const page = await this.listConversations({
      pageSize: input.limit ?? 20,
      ...(input.cursor ? { pageToken: input.cursor } : {}),
      includeArchived: input.archived,
    });
    const filtered = page.conversations.filter((conv) => Boolean(conv.annotations?.archived) === input.archived);
    const data: DesktopCompatibleThread[] = filtered.map((conv) => {
      const title = conv.annotations?.title?.trim() || conv.state?.summary?.trim() || null;
      const updatedAt = toEpochSeconds(conv.state?.updateTime ?? conv.metadata?.createTime);
      return {
        id: conv.id,
        cwd: this.#defaultCwd,
        projectName: conv.metadata?.projectId ?? null,
        name: title,
        preview: conv.state?.summary?.trim() || title || conv.id,
        source: "antigravity",
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        path: this.#resolveTranscriptPath(conv.id),
      };
    });
    return { data, nextCursor: page.nextPageToken };
  }
}
