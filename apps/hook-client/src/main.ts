#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import net from "node:net";

import {
  hookIpcResponseSchema,
  MAX_IPC_LINE_BYTES,
  type HookIpcResponse,
} from "@codex-feishu/bridge/ipc/protocol";
import { normalizeHookInput, renderHookResponse } from "@codex-feishu/codex/hook-event";
import type { HookEnvelope } from "@codex-feishu/core/contracts";

export interface HookClientConnectionOptions {
  socketPath: string;
  installationNonce: string;
}

function connectionOptionsFromEnvironment(): HookClientConnectionOptions {
  const socketPath = process.env.CODEX_FEISHU_SYNC_SOCKET_PATH;
  const installationNonce = process.env.CODEX_FEISHU_SYNC_INSTALL_NONCE;
  if (!socketPath || !installationNonce) {
    throw new Error("Hook IPC is not configured");
  }
  return { socketPath, installationNonce };
}

export function sendHookWithin(
  timeoutMs: number,
  payload: HookEnvelope,
  connection: HookClientConnectionOptions = connectionOptionsFromEnvironment(),
): Promise<HookIpcResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(connection.socketPath);
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let settled = false;

    const finish = (error: Error | null, response?: HookIpcResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else resolve(response as HookIpcResponse);
    };

    const timeout = setTimeout(() => finish(new Error("Hook IPC timed out")), timeoutMs);
    timeout.unref();

    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ nonce: connection.installationNonce, type: "hook", payload })}\n`);
    });
    socket.on("error", (error) => finish(error));
    socket.on("end", () => finish(new Error("Hook IPC closed without a response")));
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      const newlineIndex = chunk.indexOf(0x0a);
      const lineChunk = newlineIndex === -1 ? chunk : chunk.subarray(0, newlineIndex);
      receivedBytes += lineChunk.length;
      if (receivedBytes > MAX_IPC_LINE_BYTES) {
        finish(new Error("Hook IPC response exceeded 1 MiB"));
        return;
      }
      chunks.push(lineChunk);
      if (newlineIndex === -1) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, receivedBytes).toString("utf8")) as unknown;
        finish(null, hookIpcResponseSchema.parse(parsed));
      } catch {
        finish(new Error("Hook IPC returned an invalid response"));
      }
    });
  });
}

async function readStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += buffer.length;
    if (bytes > maxBytes) throw new Error("Hook input exceeded 1 MiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

export async function main(): Promise<void> {
  let fallback: Record<string, never> | undefined;
  try {
    const input = JSON.parse(await readStdin(MAX_IPC_LINE_BYTES)) as unknown;
    if (typeof input === "object" && input !== null && "hook_event_name" in input && input.hook_event_name === "Stop") {
      fallback = {};
    }
    const result = await sendHookWithin(1_500, normalizeHookInput(input));
    process.stdout.write(JSON.stringify(renderHookResponse(result.continuationPrompt)));
  } catch {
    if (fallback) process.stdout.write(JSON.stringify(fallback));
    process.exitCode = 0;
  }
}

const entryPoint = process.argv[1];
if (entryPoint && pathToFileURL(entryPoint).href === import.meta.url) {
  await main();
}
