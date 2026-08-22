import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import net from "node:net";

import {
  JsonRpcWriteAmbiguousError,
  JsonRpcWriteDeterministicError,
} from "@codex-feishu/codex/json-rpc-client";

import {
  DesktopIpcTransportError,
  requestDesktopRouter,
  type DesktopIpcRequest,
} from "./codex-desktop-ipc.js";

type RequestId = string | number;
type RecordValue = Record<string, unknown>;
export const MAX_SNAPSHOT_FRAME_BYTES = 64 * 1_048_576;
export const APPROVAL_FOLLOW_SETTLE_MS = 250;
export const APPROVAL_SNAPSHOT_TIMEOUT_MS = 30_000;

export interface DesktopApprovalRequest {
  id: RequestId;
  method: "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" | "item/permissions/requestApproval";
  params: RecordValue;
}

export interface DesktopApprovalSnapshot {
  ownerClientId: string;
  requests: DesktopApprovalRequest[];
}

export interface DesktopApprovalResponseInput {
  ownerClientId: string;
  method:
    | "thread-follower-command-approval-decision"
    | "thread-follower-file-approval-decision"
    | "thread-follower-permissions-request-approval-response";
  params: RecordValue;
}

export interface DesktopApprovalIpc {
  snapshot(threadId: string): Promise<DesktopApprovalSnapshot>;
  snapshotMany?(threadIds: string[]): Promise<Map<string, DesktopApprovalSnapshot>>;
  respond(input: DesktopApprovalResponseInput): Promise<void>;
}

type DiscoverDesktopOwners = (
  socketPath: string,
  hostId: string,
  threadIds: string[],
) => Promise<Map<string, string>>;

type FollowApprovalSnapshots = (
  socketPath: string,
  hostId: string,
  threadIds: string[],
) => Promise<Map<string, DesktopApprovalSnapshot>>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requestKey(requestId: RequestId): string {
  return `${typeof requestId}:${requestId}`;
}

function approvalRequest(value: unknown, expectedThreadId: string): DesktopApprovalRequest | null {
  if (!isRecord(value) || (typeof value.id !== "string" && typeof value.id !== "number") || !isRecord(value.params)) return null;
  if (
    value.method !== "item/commandExecution/requestApproval" &&
    value.method !== "item/fileChange/requestApproval" &&
    value.method !== "item/permissions/requestApproval"
  ) return null;
  if (value.params.threadId !== expectedThreadId || typeof value.params.turnId !== "string" || value.params.turnId.length === 0) return null;
  return { id: value.id, method: value.method, params: value.params };
}

export function buildDesktopApprovalSnapshotMessages(
  clientId: string,
  hostId: string,
  threadIds: string[],
): { follow: RecordValue[]; load: RecordValue[] } {
  return {
    follow: threadIds.map((threadId) => ({
      type: "broadcast",
      method: "thread-stream-following-changed",
      sourceClientId: clientId,
      version: 1,
      params: { conversationId: threadId, hostId, following: true },
    })),
    load: threadIds.map((threadId) => ({
      type: "request",
      requestId: randomUUID(),
      sourceClientId: clientId,
      version: 1,
      method: "thread-follower-load-complete-history",
      params: { conversationId: threadId },
      timeoutMs: APPROVAL_SNAPSHOT_TIMEOUT_MS - 2_000,
    })),
  };
}

interface RegisteredApproval {
  threadId: string;
  method: DesktopApprovalRequest["method"];
}

export class CodexDesktopApprovalResponder {
  readonly #ownerClientId: string;
  readonly #ipc: DesktopApprovalIpc;
  readonly #requests = new Map<string, RegisteredApproval>();

  constructor(options: { ownerClientId: string; ipc: DesktopApprovalIpc }) {
    this.#ownerClientId = options.ownerClientId;
    this.#ipc = options.ipc;
  }

  register(request: DesktopApprovalRequest): void {
    this.#requests.set(requestKey(request.id), { threadId: request.params.threadId as string, method: request.method });
  }

  resolve(requestId: RequestId): void {
    this.#requests.delete(requestKey(requestId));
  }

  respondToApproval(): never {
    throw new JsonRpcWriteDeterministicError("Desktop approval responses require the async transport");
  }

  async respondToApprovalAsync(requestId: RequestId, response: RecordValue): Promise<void> {
    const registered = this.#requests.get(requestKey(requestId));
    if (registered === undefined) throw new JsonRpcWriteDeterministicError("Desktop approval request is no longer active");
    const input = responseInput(this.#ownerClientId, registered, requestId, response);
    try {
      await this.#ipc.respond(input);
      this.#requests.delete(requestKey(requestId));
    } catch (error) {
      if (error instanceof JsonRpcWriteAmbiguousError || error instanceof JsonRpcWriteDeterministicError) throw error;
      if (error instanceof DesktopIpcTransportError && error.issued) {
        throw new JsonRpcWriteAmbiguousError("Desktop approval response outcome is unknown", { cause: error });
      }
      throw new JsonRpcWriteDeterministicError("Desktop approval response was not delivered", { cause: error });
    }
  }
}

function responseInput(
  ownerClientId: string,
  request: RegisteredApproval,
  requestId: RequestId,
  response: RecordValue,
): DesktopApprovalResponseInput {
  if (request.method === "item/permissions/requestApproval") {
    if (!isRecord(response.permissions) || (response.scope !== "turn" && response.scope !== "session")) {
      throw new JsonRpcWriteDeterministicError("Invalid desktop permissions approval response");
    }
    return {
      ownerClientId,
      method: "thread-follower-permissions-request-approval-response",
      params: { conversationId: request.threadId, requestId, response },
    };
  }
  if (!("decision" in response)) throw new JsonRpcWriteDeterministicError("Invalid desktop approval decision");
  return {
    ownerClientId,
    method: request.method === "item/commandExecution/requestApproval"
      ? "thread-follower-command-approval-decision"
      : "thread-follower-file-approval-decision",
    params: { conversationId: request.threadId, requestId, decision: response.decision },
  };
}

export interface CodexDesktopApprovalWatcherOptions {
  listMappings(): Array<{ threadId: string }>;
  shouldInspect(threadId: string): Promise<boolean>;
  ipc: DesktopApprovalIpc;
  onRequest(ownerClientId: string, request: DesktopApprovalRequest): Promise<void>;
  onResolved(ownerClientId: string, requestId: RequestId): Promise<void>;
  intervalMs?: number;
  warn?(message: string): void;
}

interface ObservedRequest {
  ownerClientId: string;
  requestId: RequestId;
}

export class CodexDesktopApprovalWatcher {
  readonly #options: CodexDesktopApprovalWatcherOptions;
  readonly #intervalMs: number;
  readonly #observedByThread = new Map<string, Map<string, ObservedRequest>>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #polling: Promise<void> | null = null;
  #closed = false;

  constructor(options: CodexDesktopApprovalWatcherOptions) {
    this.#options = options;
    this.#intervalMs = options.intervalMs ?? 1_000;
  }

  async start(): Promise<void> {
    await this.pollNow();
    if (this.#closed || this.#timer !== null) return;
    this.#timer = setInterval(() => { void this.pollNow().catch(() => undefined); }, this.#intervalMs);
    this.#timer.unref();
  }

  pollNow(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#polling ??= this.#poll().finally(() => { this.#polling = null; });
    return this.#polling;
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#polling;
  }

  async #poll(): Promise<void> {
    const inspectable: string[] = [];
    for (const mapping of this.#options.listMappings()) {
      try {
        if (!await this.#options.shouldInspect(mapping.threadId)) {
          await this.#resolveAll(mapping.threadId);
          continue;
        }
        inspectable.push(mapping.threadId);
      } catch {
        this.#options.warn?.("Unable to inspect desktop approval requests");
      }
    }
    if (this.#options.ipc.snapshotMany !== undefined) {
      try {
        const snapshots = await this.#options.ipc.snapshotMany(inspectable);
        for (const [threadId, snapshot] of snapshots) await this.#applySnapshot(threadId, snapshot);
      } catch {
        this.#options.warn?.("Unable to inspect desktop approval requests");
      }
      return;
    }
    for (const threadId of inspectable) {
      try {
        await this.#applySnapshot(threadId, await this.#options.ipc.snapshot(threadId));
      } catch {
        this.#options.warn?.("Unable to inspect desktop approval requests");
      }
    }
  }

  async #applySnapshot(threadId: string, snapshot: DesktopApprovalSnapshot): Promise<void> {
    const next = new Map<string, ObservedRequest>();
    for (const request of snapshot.requests) {
      const key = requestKey(request.id);
      next.set(key, { ownerClientId: snapshot.ownerClientId, requestId: request.id });
      await this.#options.onRequest(snapshot.ownerClientId, request);
    }
    const prior = this.#observedByThread.get(threadId);
    if (prior !== undefined) {
      for (const [key, observed] of prior) {
        if (!next.has(key) || observed.ownerClientId !== snapshot.ownerClientId) {
          await this.#options.onResolved(observed.ownerClientId, observed.requestId);
        }
      }
    }
    this.#observedByThread.set(threadId, next);
  }

  async #resolveAll(threadId: string): Promise<void> {
    const prior = this.#observedByThread.get(threadId);
    if (prior === undefined) return;
    this.#observedByThread.delete(threadId);
    for (const observed of prior.values()) {
      await this.#options.onResolved(observed.ownerClientId, observed.requestId);
    }
  }
}

export class CodexDesktopApprovalIpc implements DesktopApprovalIpc {
  readonly #socketPath: string;
  readonly #hostId: string;
  readonly #request: DesktopIpcRequest;
  readonly #discoverOwners: DiscoverDesktopOwners;
  readonly #followSnapshots: FollowApprovalSnapshots;

  constructor(options: {
    socketPath?: string;
    hostId?: string;
    request?: DesktopIpcRequest;
    discoverOwners?: DiscoverDesktopOwners;
    followSnapshots?: FollowApprovalSnapshots;
  } = {}) {
    this.#socketPath = options.socketPath ?? path.join(homedir(), ".codex", "ipc", "ipc.sock");
    this.#hostId = options.hostId ?? "local";
    this.#request = options.request ?? ((method, params, requestOptions) => requestDesktopRouter(this.#socketPath, method, params, requestOptions));
    this.#discoverOwners = options.discoverOwners ?? discoverDesktopOwners;
    this.#followSnapshots = options.followSnapshots ?? followApprovalSnapshots;
  }

  async snapshot(threadId: string): Promise<DesktopApprovalSnapshot> {
    const owners = await this.#discoverOwners(this.#socketPath, this.#hostId, [threadId]);
    if (!owners.has(threadId)) throw new JsonRpcWriteDeterministicError("Desktop task has no active owner");
    const snapshot = (await this.#followSnapshots(this.#socketPath, this.#hostId, [threadId])).get(threadId);
    if (snapshot === undefined) throw new JsonRpcWriteDeterministicError("Desktop task has no active owner");
    return snapshot;
  }

  async snapshotMany(threadIds: string[]): Promise<Map<string, DesktopApprovalSnapshot>> {
    const owners = await this.#discoverOwners(this.#socketPath, this.#hostId, threadIds);
    return this.#followSnapshots(this.#socketPath, this.#hostId, threadIds.filter((threadId) => owners.has(threadId)));
  }

  async respond(input: DesktopApprovalResponseInput): Promise<void> {
    const threadId = nonEmptyString(input.params.conversationId);
    if (threadId === null) throw new JsonRpcWriteDeterministicError("Desktop approval response has no task id");
    const result = await this.#request(input.method, input.params, { targetClientId: input.ownerClientId });
    if (result.resultType === "success") return;
    if (result.error === "no-client-found" || result.error === "no-handler-for-request" || result.error === "request-version-mismatch") {
      throw new JsonRpcWriteDeterministicError("Desktop approval response was rejected before handling");
    }
    throw new JsonRpcWriteAmbiguousError("Desktop approval response result is unknown");
  }
}

/**
 * Follows every discovered task over one IPC client. Opening one socket per
 * task overwhelms the desktop router once many Feishu groups are mapped and
 * causes the approval-bearing snapshot to be dropped.
 */
async function followApprovalSnapshots(
  socketPath: string,
  hostId: string,
  threadIds: string[],
): Promise<Map<string, DesktopApprovalSnapshot>> {
  if (threadIds.length === 0) return new Map();
  await validatePrivateSocket(socketPath);
  return new Promise<Map<string, DesktopApprovalSnapshot>>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const initializeId = randomUUID();
    const expectedThreadIds = new Set(threadIds);
    const threadIdByLoadRequest = new Map<string, string>();
    const snapshots = new Map<string, DesktopApprovalSnapshot>();
    let buffer = Buffer.alloc(0);
    let initialized = false;
    let settled = false;
    let loadTimer: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      if (initialized) finishResolve();
      else finishReject(new DesktopIpcTransportError("desktop approval snapshot timed out", false));
    }, APPROVAL_SNAPSHOT_TIMEOUT_MS);
    timer.unref();
    const finishResolve = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (loadTimer !== null) clearTimeout(loadTimer);
      socket.destroy();
      resolve(snapshots);
    };
    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (loadTimer !== null) clearTimeout(loadTimer);
      socket.destroy();
      reject(error);
    };
    const write = (message: unknown): void => {
      const body = Buffer.from(JSON.stringify(message));
      const frame = Buffer.allocUnsafe(body.length + 4);
      frame.writeUInt32LE(body.length, 0);
      body.copy(frame, 4);
      socket.write(frame);
    };
    socket.once("connect", () => {
      write({ type: "request", requestId: initializeId, version: 0, method: "initialize", params: { clientType: "codex-feishu-sync-approvals" } });
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 4) {
        const frameLength = buffer.readUInt32LE(0);
        if (frameLength === 0 || frameLength > MAX_SNAPSHOT_FRAME_BYTES) {
          return finishReject(new DesktopIpcTransportError(`invalid desktop IPC frame (${frameLength} bytes)`, initialized));
        }
        if (buffer.length < frameLength + 4) return;
        let message: unknown;
        try {
          message = JSON.parse(buffer.subarray(4, frameLength + 4).toString("utf8"));
        } catch {
          return finishReject(new DesktopIpcTransportError("invalid desktop IPC JSON", initialized));
        }
        buffer = buffer.subarray(frameLength + 4);
        if (!isRecord(message)) continue;
        if (message.type === "response" && message.requestId === initializeId) {
          const clientId = message.resultType === "success" && isRecord(message.result) ? nonEmptyString(message.result.clientId) : null;
          if (clientId === null) return finishReject(new DesktopIpcTransportError("desktop IPC initialization failed", false));
          initialized = true;
          const messages = buildDesktopApprovalSnapshotMessages(clientId, hostId, [...expectedThreadIds]);
          for (const message of messages.follow) write(message);
          for (const message of messages.load) {
            if (typeof message.requestId === "string" && isRecord(message.params)) {
              const threadId = nonEmptyString(message.params.conversationId);
              if (threadId !== null) threadIdByLoadRequest.set(message.requestId, threadId);
            }
          }
          loadTimer = setTimeout(() => {
            loadTimer = null;
            if (!settled) for (const message of messages.load) write(message);
          }, APPROVAL_FOLLOW_SETTLE_MS);
          loadTimer.unref();
          continue;
        }
        if (message.type === "response" && typeof message.requestId === "string" && message.resultType === "error") {
          const threadId = threadIdByLoadRequest.get(message.requestId);
          if (threadId !== undefined) {
            threadIdByLoadRequest.delete(message.requestId);
            expectedThreadIds.delete(threadId);
            if (snapshots.size === expectedThreadIds.size) finishResolve();
          }
          continue;
        }
        if (message.type !== "broadcast" || message.method !== "thread-stream-state-changed" || !isRecord(message.params)) continue;
        const threadId = nonEmptyString(message.params.conversationId);
        const ownerClientId = nonEmptyString(message.sourceClientId);
        if (threadId === null || !expectedThreadIds.has(threadId) || ownerClientId === null || !isRecord(message.params.change) || message.params.change.type !== "snapshot") continue;
        const state = isRecord(message.params.change.conversationState) ? message.params.change.conversationState : null;
        const raw = state !== null && Array.isArray(state.requests) ? state.requests : [];
        snapshots.set(threadId, { ownerClientId, requests: raw.flatMap((value) => {
          const request = approvalRequest(value, threadId);
          return request === null ? [] : [request];
        }) });
        if (snapshots.size === expectedThreadIds.size) finishResolve();
      }
    });
    socket.once("error", (error) => {
      if (initialized) finishResolve();
      else finishReject(new DesktopIpcTransportError(error.message, false));
    });
    socket.once("close", () => {
      if (initialized) finishResolve();
      else finishReject(new DesktopIpcTransportError("desktop IPC connection closed", false));
    });
  });
}

async function validatePrivateSocket(socketPath: string): Promise<void> {
  const socket = await lstat(socketPath).catch(() => null);
  const parent = await lstat(path.dirname(socketPath)).catch(() => null);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (socket === null || !socket.isSocket() || (uid !== null && socket.uid !== uid)) throw new DesktopIpcTransportError("desktop IPC socket unavailable", false);
  if (parent === null || !parent.isDirectory() || (uid !== null && parent.uid !== uid) || (parent.mode & 0o022) !== 0) {
    throw new DesktopIpcTransportError("desktop IPC directory is not private", false);
  }
}

/**
 * Discovers every desktop-owned mapped task over one short-lived connection.
 * Unowned task requests intentionally have no response, so a small collection
 * window avoids N sequential six-second timeouts.
 */
async function discoverDesktopOwners(socketPath: string, hostId: string, threadIds: string[]): Promise<Map<string, string>> {
  if (threadIds.length === 0) return new Map();
  await validatePrivateSocket(socketPath);
  return new Promise<Map<string, string>>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const initializeId = randomUUID();
    const requests = new Map<string, string>();
    const owners = new Map<string, string>();
    let buffer = Buffer.alloc(0);
    let initialized = false;
    let settled = false;
    let collectionTimer: ReturnType<typeof setTimeout> | null = null;
    const overallTimer = setTimeout(() => finishReject(new DesktopIpcTransportError("desktop owner discovery timed out", initialized)), 3_000);
    overallTimer.unref();
    const finishResolve = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (collectionTimer !== null) clearTimeout(collectionTimer);
      socket.destroy();
      resolve(owners);
    };
    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (collectionTimer !== null) clearTimeout(collectionTimer);
      socket.destroy();
      reject(error);
    };
    const write = (message: unknown): void => {
      const body = Buffer.from(JSON.stringify(message));
      const frame = Buffer.allocUnsafe(body.length + 4);
      frame.writeUInt32LE(body.length, 0);
      body.copy(frame, 4);
      socket.write(frame);
    };
    socket.once("connect", () => {
      write({ type: "request", requestId: initializeId, version: 0, method: "initialize", params: { clientType: "codex-feishu-sync-approval-discovery" } });
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 4) {
        const frameLength = buffer.readUInt32LE(0);
        if (frameLength === 0 || frameLength > 1_048_576) return finishReject(new DesktopIpcTransportError("invalid desktop IPC frame", initialized));
        if (buffer.length < frameLength + 4) return;
        let message: unknown;
        try {
          message = JSON.parse(buffer.subarray(4, frameLength + 4).toString("utf8"));
        } catch {
          return finishReject(new DesktopIpcTransportError("invalid desktop IPC JSON", initialized));
        }
        buffer = buffer.subarray(frameLength + 4);
        if (!isRecord(message) || message.type !== "response" || typeof message.requestId !== "string") continue;
        if (message.requestId === initializeId) {
          const clientId = message.resultType === "success" && isRecord(message.result) ? nonEmptyString(message.result.clientId) : null;
          if (clientId === null) return finishReject(new DesktopIpcTransportError("desktop IPC initialization failed", false));
          initialized = true;
          for (const threadId of threadIds) {
            const requestId = randomUUID();
            requests.set(requestId, threadId);
            write({
              type: "request",
              requestId,
              sourceClientId: clientId,
              version: 1,
              method: "thread-owner-discovery",
              params: { hostId, conversationId: threadId },
              timeoutMs: 750,
            });
          }
          collectionTimer = setTimeout(finishResolve, 1_000);
          collectionTimer.unref();
          continue;
        }
        const threadId = requests.get(message.requestId);
        if (threadId === undefined || message.resultType !== "success") continue;
        const ownerClientId = nonEmptyString(message.handledByClientId);
        if (ownerClientId !== null) owners.set(threadId, ownerClientId);
        if (owners.size === threadIds.length) finishResolve();
      }
    });
    socket.once("error", (error) => finishReject(new DesktopIpcTransportError(error.message, initialized)));
    socket.once("close", () => finishReject(new DesktopIpcTransportError("desktop IPC connection closed", initialized)));
  });
}
