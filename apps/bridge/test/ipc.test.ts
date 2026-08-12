import { spawn } from "node:child_process";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { SyncStore } from "@codex-feishu/core/store";
import { afterEach, describe, expect, it } from "vitest";

import { sendHookWithin } from "../../hook-client/src/main.js";
import { MAX_IPC_LINE_BYTES, type HookIpcResponse } from "../src/ipc/protocol.js";
import { createHookIpcServer, type HookIpcServer } from "../src/ipc/server.js";

const installationNonce = "0123456789abcdef0123456789abcdef";
const tempDirectories: string[] = [];
const openServers: HookIpcServer[] = [];

const stopHook = {
  sessionId: "thr-1",
  turnId: "turn-1",
  event: "Stop" as const,
  cwd: "/repo",
  model: null,
  prompt: null,
  lastAssistantMessage: "done",
  stopHookActive: false,
};

async function makeRunDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-feishu-ipc-"));
  tempDirectories.push(root);
  return path.join(root, "run");
}

function exchange(socketPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(line));
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

function requestLine(payload = stopHook, nonce = installationNonce): string {
  return `${JSON.stringify({ nonce, type: "hook", payload })}\n`;
}

function runHookClient(input: string, socketPath: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "tsx", "apps/hook-client/src/main.ts"], {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      env: {
        ...process.env,
        CODEX_FEISHU_SYNC_SOCKET_PATH: socketPath,
        CODEX_FEISHU_SYNC_INSTALL_NONCE: installationNonce,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (exitCode) => {
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode,
      });
    });
    child.stdin.end(input);
  });
}

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("hook IPC server", () => {
  it("creates a private run directory and socket", async () => {
    const runDirectory = await makeRunDirectory();
    const server = await createHookIpcServer({
      runDirectory,
      installationNonce,
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(server);

    expect((await lstat(runDirectory)).mode & 0o777).toBe(0o700);
    expect((await lstat(server.socketPath)).mode & 0o777).toBe(0o600);
  });

  it("authenticates hook requests and returns one queued continuation across duplicate Stop delivery", async () => {
    const store = SyncStore.open(":memory:");
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
    store.enqueueInput({
      threadId: "thr-1",
      messageId: "msg-1",
      createdAt: 1,
      text: "next requirement",
      attachments: [],
    });
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      onHook: async (event) => ({
        continuationPrompt:
          event.event === "Stop" && !event.stopHookActive ? store.claimNextInput(event.sessionId)?.text ?? null : null,
      }),
    });
    openServers.push(server);

    const first = JSON.parse(await exchange(server.socketPath, requestLine())) as HookIpcResponse;
    const duplicate = JSON.parse(await exchange(server.socketPath, requestLine())) as HookIpcResponse;

    expect(first).toEqual({ continuationPrompt: "next requirement" });
    expect(duplicate).toEqual({ continuationPrompt: null });
    store.close();
  });

  it("rejects a missing or incorrect installation nonce before invoking the hook handler", async () => {
    let handled = 0;
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      onHook: async () => {
        handled += 1;
        return { continuationPrompt: null };
      },
    });
    openServers.push(server);

    const missing = `${JSON.stringify({ type: "hook", payload: stopHook })}\n`;
    expect(await exchange(server.socketPath, missing)).toBe("");
    expect(await exchange(server.socketPath, requestLine(stopHook, "wrong-nonce"))).toBe("");
    expect(handled).toBe(0);
  });

  it("rejects unknown message types and hook envelopes that fail schema validation", async () => {
    let handled = 0;
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      onHook: async () => {
        handled += 1;
        return { continuationPrompt: null };
      },
    });
    openServers.push(server);

    const unknown = `${JSON.stringify({ nonce: installationNonce, type: "control", payload: stopHook })}\n`;
    const malformed = requestLine({ ...stopHook, event: "BeforeToolUse" } as typeof stopHook);
    expect(await exchange(server.socketPath, unknown)).toBe("");
    expect(await exchange(server.socketPath, malformed)).toBe("");
    expect(handled).toBe(0);
  });

  it("closes a connection whose JSONL request exceeds 1 MiB", async () => {
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(server);

    const oversized = `${"x".repeat(MAX_IPC_LINE_BYTES + 1)}\n`;
    expect(await exchange(server.socketPath, oversized)).toBe("");
  });
});

describe("hook IPC client", () => {
  it("times out an unresponsive daemon in less than two seconds", async () => {
    const runDirectory = await makeRunDirectory();
    await chmod(path.dirname(runDirectory), 0o700);
    const socketPath = path.join(path.dirname(runDirectory), "unresponsive.sock");
    let acceptedSocket: net.Socket | undefined;
    const hangingServer = net.createServer((socket) => {
      acceptedSocket = socket;
    });
    await new Promise<void>((resolve, reject) => {
      hangingServer.once("error", reject);
      hangingServer.listen(socketPath, resolve);
    });

    const startedAt = performance.now();
    await expect(
      sendHookWithin(100, stopHook, { socketPath, installationNonce }),
    ).rejects.toThrow(/timed out/i);
    expect(performance.now() - startedAt).toBeLessThan(2_000);

    acceptedSocket?.destroy();
    await new Promise<void>((resolve, reject) => hangingServer.close((error) => (error ? reject(error) : resolve())));
  });

  it("fails open with valid empty Stop JSON when the daemon is offline", async () => {
    const missingSocket = path.join(await makeRunDirectory(), "missing.sock");
    const startedAt = performance.now();
    const { stdout, stderr, exitCode } = await runHookClient(
      JSON.stringify({
          session_id: "thr-1",
          turn_id: "turn-1",
          cwd: "/repo",
          hook_event_name: "Stop",
          stop_hook_active: false,
          last_assistant_message: "done",
      }),
      missingSocket,
    );

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe("{}");
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});
