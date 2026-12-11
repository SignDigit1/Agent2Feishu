#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import net from "node:net";
import { pathToFileURL } from "node:url";

import { endpointFromEnvironment } from "@codex-feishu/antigravity/conversation-service";
import {
  normalizeAntigravityHookInput,
  renderAntigravityHookResponse,
} from "@codex-feishu/antigravity/hook-event";
import {
  antigravityConfigPath,
  antigravityHookSocketPath,
  antigravityRuntimePaths,
  writeAntigravityLsEndpoint,
} from "@codex-feishu/bridge/antigravity-runtime";
import {
  hookIpcResponseSchema,
  MAX_IPC_LINE_BYTES,
  type HookIpcResponse,
} from "@codex-feishu/bridge/ipc/protocol";
import type { HookEnvelope } from "@codex-feishu/core/contracts";

export interface AntigravityHookConnectionOptions {
  socketPath: string;
  installationNonce: string;
}

export async function resolveAntigravityHookConnection(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AntigravityHookConnectionOptions> {
  const paths = antigravityRuntimePaths();
  const socketPath = env.ANTIGRAVITY_FEISHU_SYNC_SOCKET_PATH?.trim() || antigravityHookSocketPath(paths);
  let installationNonce = env.ANTIGRAVITY_FEISHU_SYNC_INSTALL_NONCE?.trim();

  if (!installationNonce) {
    try {
      const raw = await readFile(antigravityConfigPath(paths), "utf8");
      const parsed = JSON.parse(raw) as { installNonce?: unknown };
      if (typeof parsed.installNonce === "string" && parsed.installNonce.trim().length > 0) {
        installationNonce = parsed.installNonce.trim();
      }
    } catch {
      // Fall through to missing nonce error.
    }
  }

  if (!socketPath || !installationNonce) {
    throw new Error("Antigravity Feishu Hook IPC is not configured");
  }
  return { socketPath, installationNonce };
}

export function sendAntigravityHookWithin(
  timeoutMs: number,
  payload: HookEnvelope,
  connection: AntigravityHookConnectionOptions,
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

    const timeout = setTimeout(() => finish(new Error("Antigravity Hook IPC timed out")), timeoutMs);
    timeout.unref();

    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ nonce: connection.installationNonce, type: "hook", payload })}\n`);
    });
    socket.on("error", (error) => finish(error));
    socket.on("end", () => finish(new Error("Antigravity Hook IPC closed without a response")));
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      const newlineIndex = chunk.indexOf(0x0a);
      const lineChunk = newlineIndex === -1 ? chunk : chunk.subarray(0, newlineIndex);
      receivedBytes += lineChunk.length;
      if (receivedBytes > MAX_IPC_LINE_BYTES) {
        finish(new Error("Antigravity Hook IPC response exceeded 1 MiB"));
        return;
      }
      chunks.push(lineChunk);
      if (newlineIndex === -1) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, receivedBytes).toString("utf8")) as unknown;
        finish(null, hookIpcResponseSchema.parse(parsed));
      } catch {
        finish(new Error("Antigravity Hook IPC returned an invalid response"));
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
  try {
    const endpoint = endpointFromEnvironment();
    if (endpoint) {
      await writeAntigravityLsEndpoint(antigravityRuntimePaths(), endpoint).catch(() => undefined);
    }

    const input = JSON.parse(await readStdin(MAX_IPC_LINE_BYTES)) as unknown;
    const normalized = await normalizeAntigravityHookInput(input);
    if (normalized.envelope === null) {
      process.stdout.write(JSON.stringify(renderAntigravityHookResponse(normalized.hookEventName, null)));
      return;
    }

    const connection = await resolveAntigravityHookConnection();
    const timeoutMs = normalized.hookEventName === "Stop" ? 5_000 : 2_000;
    const result = await sendAntigravityHookWithin(timeoutMs, normalized.envelope, connection);
    process.stdout.write(
      JSON.stringify(renderAntigravityHookResponse(normalized.hookEventName, result.continuationPrompt)),
    );
  } catch {
    // Always fail open with valid empty protojson so hooks never block Antigravity.
    process.stdout.write("{}");
    process.exitCode = 0;
  }
}

const entryPoint = process.argv[1];
const isDirectExecution =
  typeof entryPoint === "string" &&
  (entryPoint.endsWith("main.cjs") ||
    entryPoint.endsWith("antigravity-feishu-hook") ||
    (typeof import.meta?.url === "string" && pathToFileURL(entryPoint).href === import.meta.url));
if (isDirectExecution) {
  void main();
}
