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
import { DesktopIpcFrameDecoder } from "./codex-desktop-ipc-framing.js";
import {
  reduceDesktopApprovalStreamChange,
  type DesktopApprovalStreamState,
} from "./desktop-approval-stream.js";

type RequestId = string | number;
type RecordValue = Record<string, unknown>;
// Desktop currently emits a complete task snapshot when a follower attaches.
// Real tasks can carry a large complete-history snapshot before their small
// pending approval request. Keep a defensive ceiling for the private socket,
// but leave enough headroom for long-running desktop tasks.
export const MAX_SNAPSHOT_FRAME_BYTES = 256 * 1_048_576;
export const APPROVAL_FOLLOW_SETTLE_MS = 250;
export const APPROVAL_SNAPSHOT_TIMEOUT_MS = 30_000;
export const APPROVAL_DISCOVERY_BATCH_SIZE = 50;
export const APPROVAL_SNAPSHOT_RECOVERY_LIMIT = 20;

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
  subscribe?(input: DesktopApprovalSubscriptionInput): Promise<DesktopApprovalSubscription>;
  respond(input: DesktopApprovalResponseInput): Promise<void>;
}

export interface DesktopApprovalSubscriptionInput {
  listThreadIds(): string[];
  onSnapshot(threadId: string, snapshot: DesktopApprovalSnapshot): Promise<void>;
  onUnavailable(threadId: string): Promise<void>;
  reconcileIntervalMs: number;
  warn?(message: string): void;
}

export interface DesktopApprovalSubscription {
  refresh(): Promise<void>;
  close(): Promise<void>;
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
  ipc: DesktopApprovalIpc;
  onRequest(ownerClientId: string, request: DesktopApprovalRequest): Promise<void>;
  onResolved(ownerClientId: string, requestId: RequestId): Promise<void>;
  intervalMs?: number;
  warn?(message: string): void;
}

interface ObservedRequest {
  ownerClientId: string;
  requestId: RequestId;
  missingPolls: number;
}

export class CodexDesktopApprovalWatcher {
  readonly #options: CodexDesktopApprovalWatcherOptions;
  readonly #intervalMs: number;
  readonly #observedByThread = new Map<string, Map<string, ObservedRequest>>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #polling: Promise<void> | null = null;
  #subscription: DesktopApprovalSubscription | null = null;
  #closed = false;

  constructor(options: CodexDesktopApprovalWatcherOptions) {
    this.#options = options;
    // With the production IPC adapter this interval only reconciles lightweight
    // task ownership. Snapshot history is loaded once per owner connection;
    // subsequent approval changes arrive over the persistent subscription.
    this.#intervalMs = options.intervalMs ?? 10_000;
  }

  async start(): Promise<void> {
    if (this.#options.ipc.subscribe !== undefined) {
      this.#subscription = await this.#options.ipc.subscribe({
        listThreadIds: () => this.#options.listMappings().map((mapping) => mapping.threadId),
        onSnapshot: (threadId, snapshot) => this.#applySnapshot(threadId, snapshot),
        onUnavailable: (threadId) => this.#resolveAll(threadId),
        reconcileIntervalMs: this.#intervalMs,
        warn: this.#options.warn,
      });
      return;
    }
    await this.pollNow();
    if (this.#closed || this.#timer !== null) return;
    this.#timer = setInterval(() => { void this.pollNow().catch(() => undefined); }, this.#intervalMs);
    this.#timer.unref();
  }

  pollNow(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#subscription !== null) return this.#subscription.refresh();
    this.#polling ??= this.#poll().finally(() => { this.#polling = null; });
    return this.#polling;
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#subscription?.close();
    this.#subscription = null;
    await this.#polling;
  }

  async #poll(): Promise<void> {
    const inspectable = this.#options.listMappings().map((mapping) => mapping.threadId);
    if (this.#options.ipc.snapshotMany !== undefined) {
      try {
        const snapshots = await this.#options.ipc.snapshotMany(inspectable);
        for (const [threadId, snapshot] of snapshots) await this.#applySnapshot(threadId, snapshot);
      } catch (error) {
        this.#options.warn?.(`Unable to inspect desktop approval requests: ${error instanceof Error ? error.message : "unknown error"}`);
      }
      return;
    }
    for (const threadId of inspectable) {
      try {
        await this.#applySnapshot(threadId, await this.#options.ipc.snapshot(threadId));
      } catch (error) {
        this.#options.warn?.(`Unable to inspect desktop approval requests: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }
  }

  async #applySnapshot(threadId: string, snapshot: DesktopApprovalSnapshot): Promise<void> {
    const next = new Map<string, ObservedRequest>();
    for (const request of snapshot.requests) {
      const key = requestKey(request.id);
      next.set(key, { ownerClientId: snapshot.ownerClientId, requestId: request.id, missingPolls: 0 });
      await this.#options.onRequest(snapshot.ownerClientId, request);
    }
    const prior = this.#observedByThread.get(threadId);
    if (prior !== undefined) {
      for (const [key, observed] of prior) {
        const current = next.get(key);
        if (current !== undefined && observed.ownerClientId !== snapshot.ownerClientId) {
          await this.#options.onResolved(observed.ownerClientId, observed.requestId);
        } else if (current === undefined && observed.missingPolls + 1 >= 2) {
          await this.#options.onResolved(observed.ownerClientId, observed.requestId);
        } else if (current === undefined) {
          next.set(key, { ...observed, missingPolls: observed.missingPolls + 1 });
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
    const snapshots = new Map<string, DesktopApprovalSnapshot>();
    for (let offset = 0; offset < threadIds.length; offset += APPROVAL_DISCOVERY_BATCH_SIZE) {
      const batch = threadIds.slice(offset, offset + APPROVAL_DISCOVERY_BATCH_SIZE);
      const owners = await this.#discoverOwners(this.#socketPath, this.#hostId, batch);
      const followed = await this.#followSnapshots(this.#socketPath, this.#hostId, batch.filter((threadId) => owners.has(threadId)));
      for (const [threadId, snapshot] of followed) snapshots.set(threadId, snapshot);
    }
    return snapshots;
  }

  async subscribe(input: DesktopApprovalSubscriptionInput): Promise<DesktopApprovalSubscription> {
    const subscription = new PersistentDesktopApprovalSubscription({
      socketPath: this.#socketPath,
      hostId: this.#hostId,
      ...input,
    });
    subscription.start();
    return subscription;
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

interface PersistentDesktopApprovalSubscriptionOptions extends DesktopApprovalSubscriptionInput {
  socketPath: string;
  hostId: string;
}

/**
 * Keeps one follower connected to the desktop router. Complete history is
 * requested only when a task first gains an owner (or after reconnection);
 * later approval changes arrive as state broadcasts on the same socket.
 */
class PersistentDesktopApprovalSubscription implements DesktopApprovalSubscription {
  readonly #options: PersistentDesktopApprovalSubscriptionOptions;
  readonly #owners = new Map<string, string>();
  readonly #ownerMisses = new Map<string, number>();
  readonly #discoveryRequests = new Map<string, string>();
  readonly #discoveredOwners = new Map<string, string>();
  readonly #loadQueue: string[] = [];
  readonly #queuedLoads = new Set<string>();
  readonly #followSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #streamStateByThread = new Map<string, DesktopApprovalStreamState>();
  readonly #snapshotResyncPending = new Set<string>();
  #socket: net.Socket | null = null;
  #clientId: string | null = null;
  #initializeId: string | null = null;
  #decoder: DesktopIpcFrameDecoder | null = null;
  #discoveryTimer: ReturnType<typeof setTimeout> | null = null;
  #reconcileTimer: ReturnType<typeof setInterval> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #loadInFlight: { threadId: string; requestId: string; timer: ReturnType<typeof setTimeout> } | null = null;
  #discoveryActive = false;
  #refreshPending = false;
  #connecting = false;
  #closed = false;
  #work = Promise.resolve();
  #lastWarning: string | null = null;

  constructor(options: PersistentDesktopApprovalSubscriptionOptions) {
    this.#options = options;
  }

  start(): void {
    void this.#connect();
    this.#reconcileTimer = setInterval(() => { void this.refresh(); }, this.#options.reconcileIntervalMs);
    this.#reconcileTimer.unref();
  }

  async refresh(): Promise<void> {
    if (this.#closed) return;
    if (this.#clientId === null) {
      await this.#connect();
      return;
    }
    this.#beginDiscovery();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#reconcileTimer !== null) clearInterval(this.#reconcileTimer);
    if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
    if (this.#discoveryTimer !== null) clearTimeout(this.#discoveryTimer);
    if (this.#loadInFlight !== null) clearTimeout(this.#loadInFlight.timer);
    for (const timer of this.#followSettleTimers.values()) clearTimeout(timer);
    this.#reconcileTimer = null;
    this.#reconnectTimer = null;
    this.#discoveryTimer = null;
    this.#loadInFlight = null;
    this.#followSettleTimers.clear();
    this.#socket?.destroy();
    this.#socket = null;
    await this.#work;
  }

  async #connect(): Promise<void> {
    if (this.#closed || this.#connecting || this.#socket !== null) return;
    this.#connecting = true;
    try {
      await validatePrivateSocket(this.#options.socketPath);
    } catch (error) {
      this.#connecting = false;
      this.#warn(error instanceof Error ? error.message : "desktop IPC socket unavailable");
      this.#scheduleReconnect();
      return;
    }
    if (this.#closed) {
      this.#connecting = false;
      return;
    }
    const socket = net.createConnection(this.#options.socketPath);
    this.#socket = socket;
    const initializeId = randomUUID();
    this.#initializeId = initializeId;
    this.#decoder = new DesktopIpcFrameDecoder(MAX_SNAPSHOT_FRAME_BYTES, (message) => this.#onMessage(message));
    socket.once("connect", () => {
      this.#connecting = false;
      this.#write({ type: "request", requestId: initializeId, version: 0, method: "initialize", params: { clientType: "codex-feishu-sync-approval-stream" } });
    });
    socket.on("data", (chunk) => {
      try {
        this.#decoder?.push(Buffer.from(chunk));
      } catch (error) {
        this.#warn(error instanceof Error ? error.message : "invalid desktop IPC frame");
        socket.destroy();
      }
    });
    socket.once("error", (error) => this.#warn(error.message));
    socket.once("close", () => this.#onDisconnect(socket));
  }

  #onDisconnect(socket: net.Socket): void {
    if (this.#socket !== socket) return;
    this.#socket = null;
    this.#decoder = null;
    this.#clientId = null;
    this.#initializeId = null;
    this.#connecting = false;
    this.#discoveryActive = false;
    this.#refreshPending = false;
    this.#discoveryRequests.clear();
    this.#discoveredOwners.clear();
    if (this.#discoveryTimer !== null) clearTimeout(this.#discoveryTimer);
    this.#discoveryTimer = null;
    if (this.#loadInFlight !== null) clearTimeout(this.#loadInFlight.timer);
    this.#loadInFlight = null;
    this.#loadQueue.length = 0;
    this.#queuedLoads.clear();
    for (const timer of this.#followSettleTimers.values()) clearTimeout(timer);
    this.#followSettleTimers.clear();
    this.#owners.clear();
    this.#ownerMisses.clear();
    this.#streamStateByThread.clear();
    this.#snapshotResyncPending.clear();
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer !== null) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#connect();
    }, 5_000);
    this.#reconnectTimer.unref();
  }

  #write(message: unknown): void {
    if (this.#socket === null || this.#socket.destroyed) return;
    const body = Buffer.from(JSON.stringify(message));
    const frame = Buffer.allocUnsafe(body.length + 4);
    frame.writeUInt32LE(body.length, 0);
    body.copy(frame, 4);
    this.#socket.write(frame);
  }

  #onMessage(message: unknown): void {
    if (!isRecord(message)) return;
    if (message.type === "response" && message.requestId === this.#initializeId) {
      const clientId = message.resultType === "success" && isRecord(message.result) ? nonEmptyString(message.result.clientId) : null;
      if (clientId === null) {
        this.#warn("desktop IPC initialization failed");
        this.#socket?.destroy();
        return;
      }
      this.#clientId = clientId;
      this.#lastWarning = null;
      this.#beginDiscovery();
      return;
    }
    if (message.type === "response" && typeof message.requestId === "string") {
      const discoveredThreadId = this.#discoveryRequests.get(message.requestId);
      if (discoveredThreadId !== undefined) {
        const ownerClientId = message.resultType === "success" ? nonEmptyString(message.handledByClientId) : null;
        if (ownerClientId !== null) this.#discoveredOwners.set(discoveredThreadId, ownerClientId);
        return;
      }
      if (this.#loadInFlight?.requestId === message.requestId && message.resultType === "error") {
        this.#finishLoad(this.#loadInFlight.threadId);
      }
      return;
    }
    if (message.type !== "broadcast" || message.method !== "thread-stream-state-changed" || !isRecord(message.params)) return;
    const threadId = nonEmptyString(message.params.conversationId);
    const ownerClientId = nonEmptyString(message.sourceClientId);
    if (threadId === null || ownerClientId === null || !this.#desiredThreadIds().has(threadId) || !isRecord(message.params.change)) return;
    const reduced = reduceDesktopApprovalStreamChange(this.#streamStateByThread.get(threadId), ownerClientId, message.params.change);
    if (reduced.status === "ignored") return;
    if (reduced.status === "resync") {
      this.#requestSnapshot(threadId);
      return;
    }
    const raw = reduced.state.requests;
    this.#owners.set(threadId, ownerClientId);
    this.#ownerMisses.delete(threadId);
    this.#streamStateByThread.set(threadId, reduced.state);
    if (reduced.source === "snapshot") {
      this.#snapshotResyncPending.delete(threadId);
      const settleTimer = this.#followSettleTimers.get(threadId);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      this.#followSettleTimers.delete(threadId);
      this.#queuedLoads.delete(threadId);
      const queueIndex = this.#loadQueue.indexOf(threadId);
      if (queueIndex >= 0) this.#loadQueue.splice(queueIndex, 1);
      if (this.#loadInFlight?.threadId === threadId) this.#finishLoad(threadId);
    }
    if (!reduced.requestsChanged) return;
    const snapshot: DesktopApprovalSnapshot = {
      ownerClientId,
      requests: raw.flatMap((value) => {
        const request = approvalRequest(value, threadId);
        return request === null ? [] : [request];
      }),
    };
    this.#queueWork(() => this.#options.onSnapshot(threadId, snapshot));
  }

  #requestSnapshot(threadId: string): void {
    if (this.#clientId === null || this.#snapshotResyncPending.has(threadId)) return;
    this.#snapshotResyncPending.add(threadId);
    this.#write({
      type: "broadcast",
      method: "thread-stream-following-changed",
      sourceClientId: this.#clientId,
      version: 1,
      params: { conversationId: threadId, hostId: this.#options.hostId, following: true },
    });
  }

  #beginDiscovery(): void {
    if (this.#clientId === null || this.#closed) return;
    if (this.#discoveryActive) {
      this.#refreshPending = true;
      return;
    }
    this.#discoveryActive = true;
    this.#discoveryRequests.clear();
    this.#discoveredOwners.clear();
    const desired = this.#desiredThreadIds();
    for (const threadId of desired) {
      const requestId = randomUUID();
      this.#discoveryRequests.set(requestId, threadId);
      this.#write({
        type: "request",
        requestId,
        sourceClientId: this.#clientId,
        version: 1,
        method: "thread-owner-discovery",
        params: { hostId: this.#options.hostId, conversationId: threadId },
        timeoutMs: 750,
      });
    }
    this.#discoveryTimer = setTimeout(() => this.#finishDiscovery(desired), 1_000);
    this.#discoveryTimer.unref();
  }

  #finishDiscovery(desiredAtStart: Set<string>): void {
    this.#discoveryTimer = null;
    this.#discoveryActive = false;
    const desiredOrder = this.#options.listThreadIds();
    const desiredNow = new Set(desiredOrder);
    // Discovery responses can arrive in any order. Follow in mapping-recency
    // order so the task the user is actively working in gets the first
    // complete-history recovery slot instead of waiting behind old tasks.
    for (const threadId of desiredOrder) {
      const ownerClientId = this.#discoveredOwners.get(threadId);
      if (ownerClientId === undefined) continue;
      this.#ownerMisses.delete(threadId);
      if (this.#owners.get(threadId) === ownerClientId) continue;
      this.#owners.set(threadId, ownerClientId);
      this.#follow(threadId);
    }
    for (const [threadId] of this.#owners) {
      if (!desiredNow.has(threadId)) {
        this.#unfollow(threadId);
        this.#owners.delete(threadId);
        this.#ownerMisses.delete(threadId);
        this.#streamStateByThread.delete(threadId);
        this.#snapshotResyncPending.delete(threadId);
        this.#queueWork(() => this.#options.onUnavailable(threadId));
        continue;
      }
      if (!desiredAtStart.has(threadId) || this.#discoveredOwners.has(threadId)) continue;
      const misses = (this.#ownerMisses.get(threadId) ?? 0) + 1;
      if (misses < 2) {
        this.#ownerMisses.set(threadId, misses);
        continue;
      }
      this.#unfollow(threadId);
      this.#owners.delete(threadId);
      this.#ownerMisses.delete(threadId);
      this.#streamStateByThread.delete(threadId);
      this.#snapshotResyncPending.delete(threadId);
      this.#queueWork(() => this.#options.onUnavailable(threadId));
    }
    this.#discoveryRequests.clear();
    this.#discoveredOwners.clear();
    if (this.#refreshPending) {
      this.#refreshPending = false;
      this.#beginDiscovery();
    }
  }

  #follow(threadId: string): void {
    if (this.#clientId === null) return;
    this.#write({
      type: "broadcast",
      method: "thread-stream-following-changed",
      sourceClientId: this.#clientId,
      version: 1,
      params: { conversationId: threadId, hostId: this.#options.hostId, following: true },
    });
    const prior = this.#followSettleTimers.get(threadId);
    if (prior !== undefined) clearTimeout(prior);
    const timer = setTimeout(() => {
      this.#followSettleTimers.delete(threadId);
      this.#enqueueLoad(threadId);
    }, APPROVAL_FOLLOW_SETTLE_MS);
    timer.unref();
    this.#followSettleTimers.set(threadId, timer);
  }

  #unfollow(threadId: string): void {
    if (this.#clientId !== null) {
      this.#write({
        type: "broadcast",
        method: "thread-stream-following-changed",
        sourceClientId: this.#clientId,
        version: 1,
        params: { conversationId: threadId, hostId: this.#options.hostId, following: false },
      });
    }
    const settleTimer = this.#followSettleTimers.get(threadId);
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    this.#followSettleTimers.delete(threadId);
    this.#queuedLoads.delete(threadId);
    const index = this.#loadQueue.indexOf(threadId);
    if (index >= 0) this.#loadQueue.splice(index, 1);
    this.#streamStateByThread.delete(threadId);
    this.#snapshotResyncPending.delete(threadId);
  }

  #enqueueLoad(threadId: string): void {
    if (!this.#owners.has(threadId) || this.#queuedLoads.has(threadId) || this.#loadInFlight?.threadId === threadId) return;
    // Every mapped task remains followed and therefore receives future live
    // approval snapshots. Bound only the expensive startup fallback that asks
    // desktop for an entire historical transcript; hundreds of those can
    // otherwise delay the active task by minutes and consume large amounts of
    // memory after a reconnect.
    if (!this.#options.listThreadIds().slice(0, APPROVAL_SNAPSHOT_RECOVERY_LIMIT).includes(threadId)) return;
    this.#queuedLoads.add(threadId);
    this.#loadQueue.push(threadId);
    this.#drainLoads();
  }

  #drainLoads(): void {
    if (this.#loadInFlight !== null || this.#clientId === null || this.#closed) return;
    const threadId = this.#loadQueue.shift();
    if (threadId === undefined) return;
    this.#queuedLoads.delete(threadId);
    if (!this.#owners.has(threadId)) {
      this.#drainLoads();
      return;
    }
    const requestId = randomUUID();
    const timer = setTimeout(() => this.#finishLoad(threadId), APPROVAL_SNAPSHOT_TIMEOUT_MS);
    timer.unref();
    this.#loadInFlight = { threadId, requestId, timer };
    this.#write({
      type: "request",
      requestId,
      sourceClientId: this.#clientId,
      version: 1,
      method: "thread-follower-load-complete-history",
      params: { conversationId: threadId },
      timeoutMs: APPROVAL_SNAPSHOT_TIMEOUT_MS - 2_000,
    });
  }

  #finishLoad(threadId: string): void {
    if (this.#loadInFlight?.threadId !== threadId) return;
    clearTimeout(this.#loadInFlight.timer);
    this.#loadInFlight = null;
    this.#drainLoads();
  }

  #desiredThreadIds(): Set<string> {
    return new Set(this.#options.listThreadIds());
  }

  #queueWork(work: () => Promise<void>): void {
    this.#work = this.#work.then(work).catch((error) => {
      this.#warn(error instanceof Error ? error.message : "desktop approval callback failed");
    });
  }

  #warn(message: string): void {
    if (message === this.#lastWarning) return;
    this.#lastWarning = message;
    this.#options.warn?.(`Unable to inspect desktop approval requests: ${message}`);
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
    const decoder = new DesktopIpcFrameDecoder(MAX_SNAPSHOT_FRAME_BYTES, (message) => {
        if (settled || !isRecord(message)) return;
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
          return;
        }
        if (message.type === "response" && typeof message.requestId === "string" && message.resultType === "error") {
          const threadId = threadIdByLoadRequest.get(message.requestId);
          if (threadId !== undefined) {
            threadIdByLoadRequest.delete(message.requestId);
            expectedThreadIds.delete(threadId);
            if (snapshots.size === expectedThreadIds.size) finishResolve();
          }
          return;
        }
        if (message.type !== "broadcast" || message.method !== "thread-stream-state-changed" || !isRecord(message.params)) return;
        const threadId = nonEmptyString(message.params.conversationId);
        const ownerClientId = nonEmptyString(message.sourceClientId);
        if (threadId === null || !expectedThreadIds.has(threadId) || ownerClientId === null || !isRecord(message.params.change) || message.params.change.type !== "snapshot") return;
        const state = isRecord(message.params.change.conversationState) ? message.params.change.conversationState : null;
        const raw = state !== null && Array.isArray(state.requests) ? state.requests : [];
        snapshots.set(threadId, { ownerClientId, requests: raw.flatMap((value) => {
          const request = approvalRequest(value, threadId);
          return request === null ? [] : [request];
        }) });
        if (snapshots.size === expectedThreadIds.size) finishResolve();
    });
    socket.on("data", (chunk) => {
      try {
        decoder.push(Buffer.from(chunk));
      } catch (error) {
        finishReject(new DesktopIpcTransportError(error instanceof Error ? error.message : "invalid desktop IPC frame", initialized));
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
    const decoder = new DesktopIpcFrameDecoder(1_048_576, (message) => {
        if (settled || !isRecord(message) || message.type !== "response" || typeof message.requestId !== "string") return;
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
          return;
        }
        const threadId = requests.get(message.requestId);
        if (threadId === undefined || message.resultType !== "success") return;
        const ownerClientId = nonEmptyString(message.handledByClientId);
        if (ownerClientId !== null) owners.set(threadId, ownerClientId);
        if (owners.size === threadIds.length) finishResolve();
    });
    socket.on("data", (chunk) => {
      try {
        decoder.push(Buffer.from(chunk));
      } catch (error) {
        finishReject(new DesktopIpcTransportError(error instanceof Error ? error.message : "invalid desktop IPC frame", initialized));
      }
    });
    socket.once("error", (error) => finishReject(new DesktopIpcTransportError(error.message, initialized)));
    socket.once("close", () => finishReject(new DesktopIpcTransportError("desktop IPC connection closed", initialized)));
  });
}
