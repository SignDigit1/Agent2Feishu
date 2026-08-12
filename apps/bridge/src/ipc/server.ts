import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmod as fsChmod,
  lstat as fsLstat,
  mkdir as fsMkdir,
  readlink as fsReadlink,
  rename as fsRename,
  symlink as fsSymlink,
  unlink as fsUnlink,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import type { HookEnvelope } from "@codex-feishu/core/contracts";
import type { SyncStore } from "@codex-feishu/core/store";

import {
  hookIpcRequestSchema,
  hookIpcResponseSchema,
  MAX_IPC_LINE_BYTES,
  type HookIpcResponse,
} from "./protocol.js";

export interface HookIpcPathOperations {
  chmod(path: string, mode: number): Promise<void>;
  lstat(path: string): Promise<Stats>;
  mkdir(path: string, options: { recursive?: boolean; mode?: number }): Promise<unknown>;
  readlink(path: string): Promise<string>;
  rename(from: string, to: string): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const defaultPathOperations: HookIpcPathOperations = {
  chmod: fsChmod,
  lstat: fsLstat,
  mkdir: fsMkdir,
  readlink: fsReadlink,
  rename: fsRename,
  symlink: fsSymlink,
  unlink: fsUnlink,
};

type IpcLeaseStore = Pick<
  SyncStore,
  | "claimIpcEndpointLease"
  | "completeStopHookDelivery"
  | "readIpcEndpointLease"
  | "readStopHookDelivery"
  | "releaseIpcEndpointLease"
>;

export interface HookIpcServerOptions {
  runDirectory: string;
  installationNonce: string;
  syncStore: IpcLeaseStore;
  requestTimeoutMs?: number;
  pathOperations?: Partial<HookIpcPathOperations>;
  onHook(event: HookEnvelope): Promise<HookIpcResponse> | HookIpcResponse;
}

export interface HookIpcServer {
  socketPath: string;
  close(): Promise<void>;
}

function nonceMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function stopDeliveryKey(event: HookEnvelope): string {
  if (event.hookId !== null && event.hookId !== undefined) {
    return JSON.stringify([event.event, event.sessionId, event.turnId, event.stopHookActive, "hook", event.hookId]);
  }
  if (event.turnId !== null) {
    return JSON.stringify([event.event, event.sessionId, event.turnId, event.stopHookActive]);
  }
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        event.sessionId,
        event.stopHookActive,
        event.cwd,
        event.model,
        event.lastAssistantMessage,
        event.hookTimestamp,
      ]),
    )
    .digest("hex");
  // Without an upstream hook ID/timestamp, identical null-turn payloads are
  // deliberately retries; distinct content gets a distinct persisted delivery.
  return JSON.stringify([event.event, event.sessionId, null, event.stopHookActive, "fingerprint", fingerprint]);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function prepareRunDirectory(runDirectory: string, operations: HookIpcPathOperations): Promise<void> {
  await operations.mkdir(runDirectory, { recursive: true, mode: 0o700 });
  const stat = await operations.lstat(runDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("IPC run path must be a real directory");
  }
  await operations.chmod(runDirectory, 0o700);
}

async function validatePublicEndpoint(pathname: string, operations: HookIpcPathOperations): Promise<boolean> {
  try {
    const stat = await operations.lstat(pathname);
    if (!stat.isSocket() && !stat.isSymbolicLink()) {
      throw new Error("IPC socket path is occupied by a non-socket file");
    }
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const finish = (error: Error | null, live = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else resolve(live);
    };
    const timeout = setTimeout(
      () => finish(new Error("Timed out while checking the existing IPC socket")),
      200,
    );
    timeout.unref();
    socket.once("connect", () => finish(null, true));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") finish(null, false);
      else finish(error);
    });
  });
}

function listen(server: net.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
}

function closeListener(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function unlinkIfPresent(pathname: string, operations: HookIpcPathOperations): Promise<void> {
  try {
    await operations.unlink(pathname);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function acquireLease(
  store: IpcLeaseStore,
  ownerToken: string,
  actualSocketPath: string,
): Promise<void> {
  for (;;) {
    const observed = store.readIpcEndpointLease("hook");
    if (observed === null) {
      if (
        store.claimIpcEndpointLease({
          name: "hook",
          ownerToken,
          socketPath: actualSocketPath,
          expectedOwnerToken: null,
        })
      ) {
        return;
      }
      continue;
    }
    if (await probeSocket(observed.socketPath)) {
      throw new Error("IPC socket is already owned by a live bridge instance");
    }
    if (
      store.claimIpcEndpointLease({
        name: "hook",
        ownerToken,
        socketPath: actualSocketPath,
        expectedOwnerToken: observed.ownerToken,
      })
    ) {
      return;
    }
  }
}

function createServer(
  options: HookIpcServerOptions,
  requestTimeoutMs: number,
  connections: Set<net.Socket>,
  processing: Set<net.Socket>,
): net.Server {
  const inFlightStops = new Map<string, Promise<HookIpcResponse>>();
  const deliverStop = (event: HookEnvelope): Promise<HookIpcResponse> => {
    const key = stopDeliveryKey(event);
    const completed = options.syncStore.readStopHookDelivery(key);
    if (completed !== null) return Promise.resolve({ continuationPrompt: completed.continuationPrompt });
    const current = inFlightStops.get(key);
    if (current !== undefined) return current;
    const delivery = (async () => {
      await options.onHook(event);
      const settled = options.syncStore.completeStopHookDelivery({
        idempotencyKey: key,
        threadId: event.sessionId,
        allowContinuation: !event.stopHookActive,
      });
      return { continuationPrompt: settled.continuationPrompt };
    })();
    inFlightStops.set(key, delivery);
    void delivery.finally(() => {
      if (inFlightStops.get(key) === delivery) inFlightStops.delete(key);
    }).catch(() => undefined);
    return delivery;
  };
  return net.createServer({ allowHalfOpen: true }, (socket) => {
    connections.add(socket);
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let handled = false;
    const requestDeadline = setTimeout(() => {
      handled = true;
      socket.destroy();
    }, requestTimeoutMs);
    requestDeadline.unref();

    const rejectRequest = (): void => {
      if (!socket.destroyed) socket.destroy();
    };

    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearTimeout(requestDeadline);
      connections.delete(socket);
    });
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;

      const newlineIndex = chunk.indexOf(0x0a);
      const lineChunk = newlineIndex === -1 ? chunk : chunk.subarray(0, newlineIndex);
      receivedBytes += lineChunk.length;
      if (receivedBytes > MAX_IPC_LINE_BYTES) {
        handled = true;
        rejectRequest();
        return;
      }
      chunks.push(lineChunk);
      if (newlineIndex === -1) return;

      handled = true;
      void (async () => {
        processing.add(socket);
        try {
          const decoded = JSON.parse(Buffer.concat(chunks, receivedBytes).toString("utf8")) as unknown;
          const request = hookIpcRequestSchema.parse(decoded);
          if (!nonceMatches(request.nonce, options.installationNonce)) {
            rejectRequest();
            return;
          }
          let response: HookIpcResponse;
          if (request.payload.event === "Stop") {
            response = await deliverStop(request.payload);
          } else {
            const handlerResponse = hookIpcResponseSchema.parse(await options.onHook(request.payload));
            response = handlerResponse;
          }
          socket.end(`${JSON.stringify(response)}\n`);
        } catch {
          rejectRequest();
        } finally {
          processing.delete(socket);
        }
      })();
    });

    socket.on("end", () => {
      if (!handled) rejectRequest();
    });
  });
}

export async function createHookIpcServer(options: HookIpcServerOptions): Promise<HookIpcServer> {
  if (options.installationNonce.length === 0) throw new Error("Installation nonce is required");
  const requestTimeoutMs = options.requestTimeoutMs ?? 1_500;
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error("IPC request timeout must be positive");
  }

  const operations = { ...defaultPathOperations, ...options.pathOperations };
  await prepareRunDirectory(options.runDirectory, operations);
  const socketPath = path.join(options.runDirectory, "bridge.sock");
  if ((await validatePublicEndpoint(socketPath, operations)) && (await probeSocket(socketPath))) {
    throw new Error("IPC socket is already in use by a live endpoint");
  }

  const ownerToken = randomUUID();
  const shortToken = ownerToken.replaceAll("-", "").slice(0, 12);
  const actualSocketPath = path.join(options.runDirectory, `b-${shortToken}.sock`);
  const temporaryLinkPath = path.join(options.runDirectory, `.bridge-${shortToken}.link`);
  const connections = new Set<net.Socket>();
  const processing = new Set<net.Socket>();
  const server = createServer(options, requestTimeoutMs, connections, processing);
  let leaseOwned = false;
  let startupComplete = false;

  const cleanupPublicLink = async (): Promise<void> => {
    if (options.syncStore.readIpcEndpointLease("hook")?.ownerToken !== ownerToken) return;
    try {
      if ((await operations.readlink(socketPath)) === actualSocketPath) {
        await operations.unlink(socketPath);
      }
    } catch (error) {
      if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== "EINVAL") throw error;
    }
  };

  try {
    await listen(server, actualSocketPath);
    await operations.chmod(actualSocketPath, 0o600);
    await acquireLease(options.syncStore, ownerToken, actualSocketPath);
    leaseOwned = true;
    await operations.symlink(actualSocketPath, temporaryLinkPath);
    await operations.rename(temporaryLinkPath, socketPath);
    startupComplete = true;
  } catch (startupError) {
    for (const connection of connections) connection.destroy();
    let cleanupError: unknown;
    try {
      await closeListener(server);
    } catch (error) {
      cleanupError = error;
    }
    try {
      await unlinkIfPresent(temporaryLinkPath, operations);
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      if (leaseOwned) options.syncStore.releaseIpcEndpointLease("hook", ownerToken);
    } catch (error) {
      cleanupError ??= error;
    }
    if (cleanupError !== undefined && startupError instanceof Error) {
      startupError.cause = cleanupError;
    }
    throw startupError;
  }

  if (!startupComplete) throw new Error("IPC server startup did not complete");

  let closePromise: Promise<void> | undefined;
  return {
    socketPath,
    close() {
      closePromise ??= (async () => {
        let firstError: unknown;
        try {
          await cleanupPublicLink();
        } catch (error) {
          firstError = error;
        }
        for (const connection of connections) {
          if (!processing.has(connection)) connection.destroy();
        }
        try {
          await closeListener(server);
        } catch (error) {
          firstError ??= error;
        }
        try {
          options.syncStore.releaseIpcEndpointLease("hook", ownerToken);
        } catch (error) {
          firstError ??= error;
        }
        if (firstError !== undefined) throw firstError;
      })();
      return closePromise;
    },
  };
}
