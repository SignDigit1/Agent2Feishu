import { randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, rename, unlink } from "node:fs/promises";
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

export interface HookIpcServerOptions {
  runDirectory: string;
  installationNonce: string;
  syncStore: Pick<SyncStore, "claimStopHookDelivery">;
  requestTimeoutMs?: number;
  onHook(event: HookEnvelope): Promise<HookIpcResponse> | HookIpcResponse;
}

export interface HookIpcServer {
  socketPath: string;
  close(): Promise<void>;
}

interface SocketIdentity {
  dev: number;
  ino: number;
}

function nonceMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function stopDeliveryKey(event: HookEnvelope): string {
  return JSON.stringify([event.event, event.sessionId, event.turnId, event.stopHookActive]);
}

async function prepareRunDirectory(runDirectory: string): Promise<void> {
  await mkdir(runDirectory, { recursive: true, mode: 0o700 });
  const stat = await lstat(runDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("IPC run path must be a real directory");
  }
  await chmod(runDirectory, 0o700);
}

function sameSocket(left: SocketIdentity, right: SocketIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function socketIdentity(socketPath: string): Promise<SocketIdentity | null> {
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket()) {
      throw new Error("IPC socket path is occupied by a non-socket file");
    }
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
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

async function removeStaleSocket(socketPath: string): Promise<void> {
  const observed = await socketIdentity(socketPath);
  if (observed === null) return;
  if (await probeSocket(socketPath)) {
    throw new Error("IPC socket is already in use by a live endpoint");
  }
  const current = await socketIdentity(socketPath);
  if (current === null) return;
  if (!sameSocket(observed, current)) {
    throw new Error("IPC socket changed while stale state was being checked");
  }
  await unlink(socketPath);
}

async function closeWithoutUnlinkingReplacement(
  server: net.Server,
  socketPath: string,
  ownedIdentity: SocketIdentity,
): Promise<void> {
  const current = await socketIdentity(socketPath);
  if (current === null || sameSocket(current, ownedIdentity)) {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    return;
  }

  const replacementPath = `${socketPath}.replacement-${randomUUID()}`;
  await rename(socketPath, replacementPath);
  try {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    if ((await socketIdentity(socketPath)) !== null) {
      throw new Error("IPC socket path was occupied while preserving a replacement endpoint");
    }
    await rename(replacementPath, socketPath);
  } catch (error) {
    if ((await socketIdentity(replacementPath)) !== null && (await socketIdentity(socketPath)) === null) {
      await rename(replacementPath, socketPath);
    }
    throw error;
  }
}

export async function createHookIpcServer(options: HookIpcServerOptions): Promise<HookIpcServer> {
  if (options.installationNonce.length === 0) {
    throw new Error("Installation nonce is required");
  }
  const requestTimeoutMs = options.requestTimeoutMs ?? 1_500;
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error("IPC request timeout must be positive");
  }
  await prepareRunDirectory(options.runDirectory);
  const socketPath = path.join(options.runDirectory, "bridge.sock");
  await removeStaleSocket(socketPath);

  const connections = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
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
      if (!socket.destroyed) {
        socket.destroy();
      }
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
        try {
          const decoded = JSON.parse(Buffer.concat(chunks, receivedBytes).toString("utf8")) as unknown;
          const request = hookIpcRequestSchema.parse(decoded);
          if (!nonceMatches(request.nonce, options.installationNonce)) {
            rejectRequest();
            return;
          }
          let response: HookIpcResponse;
          if (request.payload.event === "Stop") {
            const delivery = options.syncStore.claimStopHookDelivery({
              idempotencyKey: stopDeliveryKey(request.payload),
              threadId: request.payload.sessionId,
              allowContinuation: !request.payload.stopHookActive,
            });
            if (delivery.isNew) {
              await options.onHook(request.payload);
            }
            response = { continuationPrompt: delivery.continuationPrompt };
          } else {
            response = hookIpcResponseSchema.parse(await options.onHook(request.payload));
          }
          socket.end(`${JSON.stringify(response)}\n`);
        } catch {
          rejectRequest();
        }
      })();
    });

    socket.on("end", () => {
      if (!handled) rejectRequest();
    });
  });

  await new Promise<void>((resolve, reject) => {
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

  const ownedIdentity = await socketIdentity(socketPath);
  if (ownedIdentity === null) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("IPC socket disappeared during startup");
  }

  try {
    await chmod(socketPath, 0o600);
  } catch (error) {
    await closeWithoutUnlinkingReplacement(server, socketPath, ownedIdentity).catch(() => undefined);
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    async close() {
      if (closed) return;
      closed = true;
      for (const connection of connections) {
        connection.destroy();
      }
      await closeWithoutUnlinkingReplacement(server, socketPath, ownedIdentity);
    },
  };
}
