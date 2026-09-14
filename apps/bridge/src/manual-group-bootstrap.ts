import { createHash, randomUUID } from "node:crypto";
import { basename, normalize } from "node:path";

import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import type { OutboundIntent, SyncStore } from "@codex-feishu/core/store";
import { renderNewTaskProjectCard, renderNewTaskProjectErrorCard, type ApprovalCard } from "@codex-feishu/feishu/cards/approval-card";

import type { InboundRunner } from "./inbound-runner.js";
import type { ProjectNameResolver } from "./codex-project-names.js";

type BootstrapStore = Pick<
  SyncStore,
  | "bindThreadChat"
  | "claimOutboundIntentAttempt"
  | "completeOutboundIntent"
  | "findActiveThreadByChatId"
  | "findOutboundIntent"
  | "listActiveThreadChatMappings"
  | "markOutboundIntentAttemptNeedsConfirmation"
  | "recordOutboundIntent"
  | "releaseOutboundIntentAttempt"
  | "saveProjectPolicy"
  | "updatePendingOutboundIntentAttemptPayload"
>;

interface BootstrapCodex {
  startThread(input: {
    cwd?: string;
    approvalPolicy: "on-request";
    sandbox: "workspace-write";
    threadSource: "vscode";
  }): Promise<{ thread: { id: string; cwd: string }; cwd: string }>;
  listThreads(input: {
    archived: boolean;
    cursor: string | null;
    limit: number;
    sortKey: "updated_at";
    sortDirection: "desc";
    sourceKinds: ["vscode"];
    useStateDbOnly: true;
  }): Promise<{ data: Array<{ id: string; cwd: string; updatedAt?: number }>; nextCursor?: string | null }>;
}

interface ProjectChoice {
  projectRef: string;
  projectKey: string;
  cwd: string;
  label: string;
}

interface BootstrapPayload {
  phase: "selecting" | "issued";
  chatId: string;
  message: InboundFeishuMessage;
  projects: ProjectChoice[];
  selectedProjectRef?: string;
}

export interface ManualGroupBootstrapOptions {
  store: BootstrapStore;
  codex: BootstrapCodex;
  inbound: Pick<InboundRunner, "onMessage">;
  sendCard(input: { chatId: string; card: ApprovalCard; idempotencyKey: string }): Promise<void>;
  projectNames?: Pick<ProjectNameResolver, "refresh" | "nameForThread" | "listProjects">;
  now?(): number;
}

function requestRef(chatId: string): string {
  return `manual-group:v3:${createHash("sha256").update(`manual-group:v3:${chatId}`).digest("hex")}`;
}

function projectRef(projectKey: string, cwd: string): string {
  return `project:${createHash("sha256").update(`manual-project:${projectKey}\0${cwd}`).digest("hex")}`;
}

function normalizedCwd(cwd: string): string {
  const value = normalize(cwd);
  return value.length > 1 ? value.replace(/[\\/]+$/u, "") : value;
}

function payloadOf(intent: OutboundIntent): BootstrapPayload | null {
  if (intent.kind !== "manual-group-bootstrap" || typeof intent.payload !== "object" || intent.payload === null) return null;
  const payload = intent.payload as Partial<BootstrapPayload>;
  return (payload.phase === "selecting" || payload.phase === "issued") && typeof payload.chatId === "string" && Array.isArray(payload.projects) && typeof payload.message === "object" && payload.message !== null
    ? payload as BootstrapPayload
    : null;
}

export class ManualGroupBootstrap {
  readonly #store: BootstrapStore;
  readonly #codex: BootstrapCodex;
  readonly #inbound: Pick<InboundRunner, "onMessage">;
  readonly #sendCard: ManualGroupBootstrapOptions["sendCard"];
  readonly #projectNames: ManualGroupBootstrapOptions["projectNames"];
  readonly #now: () => number;
  readonly #ownerToken = randomUUID();

  constructor(options: ManualGroupBootstrapOptions) {
    this.#store = options.store;
    this.#codex = options.codex;
    this.#inbound = options.inbound;
    this.#sendCard = options.sendCard;
    this.#projectNames = options.projectNames;
    this.#now = options.now ?? Date.now;
  }

  async onMessage(message: InboundFeishuMessage): Promise<void> {
    if (this.#store.findActiveThreadByChatId(message.chatId) !== null) return;
    const id = requestRef(message.chatId);
    const existing = this.#store.findOutboundIntent(id);
    const projects = existing === null ? await this.#projects() : payloadOf(existing)?.projects;
    const intent = existing ?? this.#store.recordOutboundIntent(
      {
        idempotencyKey: id,
        kind: "manual-group-bootstrap",
        payload: { phase: "selecting", chatId: message.chatId, message, projects: projects ?? [] } satisfies BootstrapPayload,
        createdAt: this.#now(),
      },
    );
    if (intent.state !== "pending" || projects === undefined || payloadOf(intent)?.phase !== "selecting") return;
    await this.#sendCard({
      chatId: message.chatId,
      idempotencyKey: `manual-task-picker:${id}`,
      card: renderNewTaskProjectCard({
        requestRef: id,
        projects: projects.map(({ projectRef, label }) => ({ projectRef, label })),
      }),
    });
  }

  async onCardAction(input: { chatId: string; requestRef: string; projectRef: string }): Promise<void> {
    const stored = this.#store.findOutboundIntent(input.requestRef);
    const initial = stored === null ? null : payloadOf(stored);
    if (stored === null || stored.state !== "pending" || initial === null || initial.chatId !== input.chatId) return;
    const claim = this.#store.claimOutboundIntentAttempt({
      intent: { idempotencyKey: input.requestRef, kind: stored.kind, payload: stored.payload, createdAt: stored.createdAt },
      ownerToken: this.#ownerToken,
      now: this.#now(),
      leaseExpiresAt: this.#now() + 60_000,
    });
    if (!claim.acquired) return;
    const payload = payloadOf(claim.intent);
    if (payload === null || payload.phase !== "selecting") {
      this.#store.markOutboundIntentAttemptNeedsConfirmation(input.requestRef, this.#ownerToken);
      return;
    }
    const project = input.projectRef === "recent"
      ? null
      : payload.projects.find((candidate) => candidate.projectRef === input.projectRef) ?? undefined;
    if (project === undefined) {
      this.#store.markOutboundIntentAttemptNeedsConfirmation(input.requestRef, this.#ownerToken);
      return;
    }
    const issued: BootstrapPayload = { ...payload, phase: "issued", selectedProjectRef: input.projectRef };
    if (!this.#store.updatePendingOutboundIntentAttemptPayload(input.requestRef, this.#ownerToken, issued)) return;
    let threadId: string;
    try {
      const started = await this.#codex.startThread({
        ...(project === null ? {} : { cwd: project.cwd }),
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        threadSource: "vscode",
      });
      threadId = started.thread.id;
      const cwd = project?.cwd ?? started.thread.cwd ?? started.cwd;
      if (typeof threadId !== "string" || threadId.length === 0 || typeof cwd !== "string" || cwd.length === 0) throw new Error("thread/start returned an invalid thread");
      const projectKey = project?.projectKey ?? `manual:${threadId}`;
      this.#store.bindThreadChat({ threadId, chatId: input.chatId, projectKey, cwd });
      this.#store.saveProjectPolicy({ projectKey, accessMode: "workspace-write" });
      this.#store.completeOutboundIntent(input.requestRef, { threadId, chatId: input.chatId });
    } catch (error) {
      if (isDefiniteLocalProjectFailure(error)) {
        if (this.#store.updatePendingOutboundIntentAttemptPayload(input.requestRef, this.#ownerToken, payload)) {
          this.#store.releaseOutboundIntentAttempt(input.requestRef, this.#ownerToken);
          await this.#sendCard({
            chatId: input.chatId,
            idempotencyKey: `manual-task-create-error:${input.requestRef}:${input.projectRef}`,
            card: renderNewTaskProjectErrorCard(),
          });
          return;
        }
      }
      this.#store.markOutboundIntentAttemptNeedsConfirmation(input.requestRef, this.#ownerToken);
      throw error;
    }
    await this.#inbound.onMessage(payload.message, { freshThreadId: threadId });
  }

  async #projects(): Promise<ProjectChoice[]> {
    await this.#projectNames?.refresh();
    const projectKeys = new Map<string, string>();
    for (const mapping of this.#store.listActiveThreadChatMappings()) {
      if (typeof mapping.cwd !== "string" || mapping.cwd.trim() === "") continue;
      projectKeys.set(normalizedCwd(mapping.cwd), mapping.projectKey);
    }
    const configuredProjects = this.#projectNames?.listProjects?.() ?? [];
    if (configuredProjects.length > 0) {
      return configuredProjects.map((project) => {
        const cwd = normalizedCwd(project.rootPaths[0]!);
        const projectKey = projectKeys.get(cwd) ?? `manual-project:${createHash("sha256").update(cwd).digest("hex")}`;
        return {
          projectRef: projectRef(projectKey, cwd),
          projectKey,
          cwd,
          label: project.name,
        };
      });
    }
    const seen = new Set<string>();
    const projects: ProjectChoice[] = [];
    for (const archived of [false, true]) {
      let cursor: string | null = null;
      const cursors = new Set<string>();
      do {
        const response = await this.#codex.listThreads({
          archived,
          cursor,
          limit: 100,
          sortKey: "updated_at",
          sortDirection: "desc",
          sourceKinds: ["vscode"],
          useStateDbOnly: true,
        });
        for (const thread of response.data) {
          if (typeof thread.cwd !== "string" || thread.cwd.trim() === "") continue;
          const cwd = normalizedCwd(thread.cwd);
          if (seen.has(cwd)) continue;
          seen.add(cwd);
          const projectKey = projectKeys.get(cwd) ?? `manual-project:${createHash("sha256").update(cwd).digest("hex")}`;
          projects.push({
            projectRef: projectRef(projectKey, cwd),
            projectKey,
            cwd,
            label: this.#projectNames?.nameForThread(thread.id) ?? (basename(cwd) || "未命名项目"),
          });
        }
        const nextCursor = response.nextCursor ?? null;
        if (nextCursor === null || cursors.has(nextCursor)) break;
        cursors.add(nextCursor);
        cursor = nextCursor;
      } while (true);
    }
    return projects;
  }
}

function isDefiniteLocalProjectFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /failed to load configuration|operation not permitted|permission denied|\bEACCES\b|\bEPERM\b/iu.test(message);
}
