import { timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import type { HookEnvelope } from "@codex-feishu/core/contracts";

import {
  hookIpcRequestSchema,
  hookIpcResponseSchema,
  MAX_IPC_LINE_BYTES,
  type HookIpcResponse,
} from "./protocol.js";

export interface HookIpcServerOptions {
  runDirectory: string;
  installationNonce: string;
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

async function prepareRunDirectory(runDirectory: string): Promise<void> {
  await mkdir(runDirectory, { recursive: true, mode: 0o700 });
  const stat = await lstat(runDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("IPC run path must be a real directory");
  }
  await chmod(runDirectory, 0o700);
}

async function removeStaleSocket(socketPath: string): Promise<void> {
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket()) {
      throw new Error("IPC socket path is occupied by a non-socket file");
    }
    await unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

export async function createHookIpcServer(options: HookIpcServerOptions): Promise<HookIpcServer> {
  if (options.installationNonce.length === 0) {
    throw new Error("Installation nonce is required");
  }
  await prepareRunDirectory(options.runDirectory);
  const socketPath = path.join(options.runDirectory, "bridge.sock");
  await removeStaleSocket(socketPath);

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let handled = false;

    const rejectRequest = (): void => {
      if (!socket.destroyed) {
        socket.end();
      }
    };

    socket.on("error", () => undefined);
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
          const response = hookIpcResponseSchema.parse(await options.onHook(request.payload));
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

  try {
    await chmod(socketPath, 0o600);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(socketPath).catch(() => undefined);
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await unlink(socketPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
}
