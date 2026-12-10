import { spawn } from "node:child_process";

import type { ApplyPatchApprovalResponse } from "./generated/ApplyPatchApprovalResponse.js";
import type { ExecCommandApprovalResponse } from "./generated/ExecCommandApprovalResponse.js";
import type { InitializeResponse } from "./generated/InitializeResponse.js";
import type { RequestId } from "./generated/RequestId.js";
import type { ServerNotification } from "./generated/ServerNotification.js";
import type { ServerRequest } from "./generated/ServerRequest.js";
import type { CommandExecutionRequestApprovalResponse } from "./generated/v2/CommandExecutionRequestApprovalResponse.js";
import type { FileChangeRequestApprovalResponse } from "./generated/v2/FileChangeRequestApprovalResponse.js";
import type { ModelListParams } from "./generated/v2/ModelListParams.js";
import type { ModelListResponse } from "./generated/v2/ModelListResponse.js";
import type { PermissionsRequestApprovalResponse } from "./generated/v2/PermissionsRequestApprovalResponse.js";
import type { ThreadListParams } from "./generated/v2/ThreadListParams.js";
import type { ThreadListResponse } from "./generated/v2/ThreadListResponse.js";
import type { ThreadReadResponse } from "./generated/v2/ThreadReadResponse.js";
import type { ThreadQueueAddParams } from "./generated/v2/ThreadQueueAddParams.js";
import type { ThreadQueueAddResponse } from "./generated/v2/ThreadQueueAddResponse.js";
import type { ThreadTurnsListParams } from "./generated/v2/ThreadTurnsListParams.js";
import type { ThreadTurnsListResponse } from "./generated/v2/ThreadTurnsListResponse.js";
import type { ThreadItemsListParams } from "./generated/v2/ThreadItemsListParams.js";
import type { ThreadItemsListResponse } from "./generated/v2/ThreadItemsListResponse.js";
import type { ThreadResumeParams } from "./generated/v2/ThreadResumeParams.js";
import type { ThreadResumeResponse } from "./generated/v2/ThreadResumeResponse.js";
import type { ThreadStartParams } from "./generated/v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./generated/v2/ThreadStartResponse.js";
import type { TurnInterruptResponse } from "./generated/v2/TurnInterruptResponse.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";
import type { TurnStartResponse } from "./generated/v2/TurnStartResponse.js";
import type { TurnSteerParams } from "./generated/v2/TurnSteerParams.js";
import type { TurnSteerResponse } from "./generated/v2/TurnSteerResponse.js";
import { connectLocalAppServer } from "./websocket-process.js";
import { JsonRpcClient, type JsonlProcess, type JsonRpcInboundMethod } from "./json-rpc-client.js";

const STABLE_SERVER_NOTIFICATION_METHODS = new Set([
  "turn/started",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "turn/completed",
  "thread/archived",
  "thread/unarchived",
  "thread/name/updated",
  "thread/settings/updated",
  "serverRequest/resolved",
]);

const STABLE_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
]);

type StableServerNotificationMethod =
  | "turn/started"
  | "item/started"
  | "item/completed"
  | "item/agentMessage/delta"
  | "item/reasoning/summaryTextDelta"
  | "turn/completed"
  | "thread/archived"
  | "thread/unarchived"
  | "thread/name/updated"
  | "thread/settings/updated"
  | "serverRequest/resolved";

type StableApprovalMethod =
  | "item/commandExecution/requestApproval"
  | "item/fileChange/requestApproval"
  | "item/permissions/requestApproval"
  | "applyPatchApproval"
  | "execCommandApproval";

export type CodexNotification =
  | Extract<ServerNotification, { method: StableServerNotificationMethod }>
  | Extract<ServerRequest, { method: StableApprovalMethod }>;

export type ApprovalResponse =
  | CommandExecutionRequestApprovalResponse
  | FileChangeRequestApprovalResponse
  | PermissionsRequestApprovalResponse
  | ApplyPatchApprovalResponse
  | ExecCommandApprovalResponse;

export type SpawnProcess = (
  command: string,
  args: string[],
  options: { stdio: ["pipe", "pipe", "pipe"] },
) => JsonlProcess;

export interface CodexAppServerStartOptions {
  command?: string;
  socketPath?: string;
  experimentalApi?: boolean;
  initializeTimeoutMs?: number;
  spawnProcess?: SpawnProcess;
}

const DEFAULT_INITIALIZE_TIMEOUT_MS = 10_000;

export class CodexAppServer {
  private stopped = false;

  private constructor(
    private readonly client: JsonRpcClient,
    private readonly process: JsonlProcess,
    readonly isSharedConnection = false,
  ) {}

  static async start(options: CodexAppServerStartOptions = {}): Promise<CodexAppServer> {
    const spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    const process = options.socketPath === undefined ? spawnProcess(options.command ?? "codex", ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
    }) : await connectLocalAppServer(options.socketPath, options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS);
    process.stderr?.resume?.();
    const client = new JsonRpcClient(process);

    try {
      const initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
      await withDeadline(
        client.request<InitializeResponse>("initialize", {
          clientInfo: {
            name: "codex-feishu-sync",
            title: "Codex Feishu Sync",
            version: "0.1.0",
          },
          capabilities: {
            experimentalApi: options.experimentalApi ?? false,
            requestAttestation: false,
          },
        }),
        initializeTimeoutMs,
        `Codex App Server initialize timed out after ${initializeTimeoutMs} ms`,
      );
      client.notify("initialized");
      return new CodexAppServer(client, process, options.socketPath !== undefined);
    } catch (error) {
      process.kill?.();
      throw error;
    }
  }

  listThreads(params: ThreadListParams = {}): Promise<ThreadListResponse> {
    return this.client.request("thread/list", params);
  }

  readThread(threadId: string, includeTurns = false): Promise<ThreadReadResponse> {
    return this.client.request("thread/read", { threadId, includeTurns });
  }

  addToThreadQueue(params: ThreadQueueAddParams): Promise<ThreadQueueAddResponse> {
    return this.client.request("thread/queue/add", params);
  }

  listTurns(params: ThreadTurnsListParams): Promise<ThreadTurnsListResponse> {
    return this.client.request("thread/turns/list", params);
  }

  listItems(params: ThreadItemsListParams): Promise<ThreadItemsListResponse> {
    return this.client.request("thread/items/list", params);
  }

  resumeThread(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
    return this.client.request("thread/resume", params);
  }

  startThread(params: ThreadStartParams): Promise<ThreadStartResponse> {
    return this.client.request("thread/start", params);
  }

  startTurn(params: TurnStartParams): Promise<TurnStartResponse> {
    return this.client.request("turn/start", params);
  }

  listModels(params: ModelListParams = {}): Promise<ModelListResponse> {
    return this.client.request("model/list", params);
  }

  interruptTurn(threadId: string, turnId: string): Promise<TurnInterruptResponse> {
    return this.client.request("turn/interrupt", { threadId, turnId });
  }

  steerTurn(params: TurnSteerParams): Promise<TurnSteerResponse> {
    return this.client.request("turn/steer", params);
  }

  respondToApproval(requestId: RequestId, response: ApprovalResponse): void {
    this.client.respond(requestId, response);
  }

  respondToApprovalAsync(requestId: RequestId, response: ApprovalResponse, timeoutMs?: number): Promise<void> {
    return this.client.respondAsync(requestId, response, timeoutMs);
  }

  onNotification(listener: (notification: CodexNotification) => void): () => void {
    return this.client.onNotification((notification) => {
      if (isStableNotification(notification)) {
        listener(notification);
      }
    });
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.process.kill?.();
  }
}

const defaultSpawnProcess: SpawnProcess = (command, args, options) =>
  spawn(command, args, options) as JsonlProcess;

function isStableNotification(notification: JsonRpcInboundMethod): notification is CodexNotification {
  if (STABLE_APPROVAL_METHODS.has(notification.method)) {
    return typeof notification.id === "string" || typeof notification.id === "number";
  }
  return STABLE_SERVER_NOTIFICATION_METHODS.has(notification.method) && notification.id === undefined;
}

function withDeadline<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref();
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}
