import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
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
const openStores: SyncStore[] = [];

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

function openStore(databasePath = ":memory:"): SyncStore {
  const store = SyncStore.open(databasePath);
  openStores.push(store);
  return store;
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

async function listen(server: net.Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
}

async function closeNetServer(server: net.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function connectPartialPeer(socketPath: string, content: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => {
      socket.write(content);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function waitForSocketClose(socket: net.Socket): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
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
  for (const store of openStores.splice(0)) store.close();
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("hook IPC server", () => {
  it("creates a private run directory and socket", async () => {
    const runDirectory = await makeRunDirectory();
    const server = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: openStore(),
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(server);

    expect((await lstat(runDirectory)).mode & 0o777).toBe(0o700);
    const actualSocketPath = await realpath(server.socketPath);
    expect((await lstat(actualSocketPath)).mode & 0o777).toBe(0o600);
  });

  it("refuses to unlink and replace a live Unix-socket endpoint", async () => {
    const runDirectory = await makeRunDirectory();
    await chmod(path.dirname(runDirectory), 0o700);
    await mkdir(runDirectory, { mode: 0o700 });
    const socketPath = path.join(runDirectory, "bridge.sock");
    const liveServer = net.createServer((socket) => socket.end());
    await listen(liveServer, socketPath);

    await expect(
      createHookIpcServer({
        runDirectory,
        installationNonce,
        syncStore: openStore(),
        onHook: async () => ({ continuationPrompt: null }),
      }),
    ).rejects.toThrow(/already in use|live/i);
    expect((await lstat(socketPath)).isSocket()).toBe(true);

    await closeNetServer(liveServer);
  });

  it("prevents a racing instance from replacing an owned endpoint before atomic publication", async () => {
    const runDirectory = await makeRunDirectory();
    const databasePath = path.join(path.dirname(runDirectory), "sync.sqlite");
    const publishReached = deferred();
    const releasePublish = deferred();
    const firstPromise = createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: openStore(databasePath),
      pathOperations: {
        async rename(from, to) {
          if (to === path.join(runDirectory, "bridge.sock")) {
            publishReached.resolve();
            await releasePublish.promise;
          }
          await rename(from, to);
        },
      },
      onHook: async () => ({ continuationPrompt: null }),
    });
    try {
      const reachedBeforeStartupCompleted = await Promise.race([
        publishReached.promise.then(() => true),
        firstPromise.then(() => false),
      ]);
      expect(reachedBeforeStartupCompleted).toBe(true);

      await expect(
        createHookIpcServer({
          runDirectory,
          installationNonce,
          syncStore: openStore(databasePath),
          onHook: async () => ({ continuationPrompt: null }),
        }),
      ).rejects.toThrow(/already in use|owned|live/i);
    } finally {
      releasePublish.resolve();
    }

    const first = await firstPromise;
    openServers.push(first);
    expect(JSON.parse(await exchange(first.socketPath, requestLine()))).toEqual({ continuationPrompt: null });
  });

  it("prevents a racing instance from publishing while the owner cleans the stable path", async () => {
    const runDirectory = await makeRunDirectory();
    const databasePath = path.join(path.dirname(runDirectory), "sync.sqlite");
    const stableRemoved = deferred();
    const releaseCleanup = deferred();
    const first = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: openStore(databasePath),
      pathOperations: {
        async unlink(pathname) {
          await unlink(pathname);
          if (pathname === path.join(runDirectory, "bridge.sock")) {
            stableRemoved.resolve();
            await releaseCleanup.promise;
          }
        },
      },
      onHook: async () => ({ continuationPrompt: null }),
    });
    const closing = first.close();
    await stableRemoved.promise;
    try {
      await expect(
        createHookIpcServer({
          runDirectory,
          installationNonce,
          syncStore: openStore(databasePath),
          onHook: async () => ({ continuationPrompt: null }),
        }),
      ).rejects.toThrow(/already in use|owned|live/i);
    } finally {
      releaseCleanup.resolve();
    }
    await closing;

    const replacement = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: openStore(databasePath),
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(replacement);
    expect(JSON.parse(await exchange(replacement.socketPath, requestLine()))).toEqual({ continuationPrompt: null });
  });

  it("expires a partial JSONL peer that never sends a newline", async () => {
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      syncStore: openStore(),
      requestTimeoutMs: 50,
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(server);
    const socket = await connectPartialPeer(server.socketPath, "{\"nonce\":");

    const startedAt = performance.now();
    await waitForSocketClose(socket);

    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it("destroys an idle peer so server close stays bounded", async () => {
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      syncStore: openStore(),
      requestTimeoutMs: 5_000,
      onHook: async () => ({ continuationPrompt: null }),
    });
    const socket = await connectPartialPeer(server.socketPath, "{");
    const peerClosed = waitForSocketClose(socket);

    const startedAt = performance.now();
    await server.close();
    await peerClosed;

    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it("always closes the listener when public-path cleanup fails and makes repeated close safe", async () => {
    const runDirectory = await makeRunDirectory();
    const databasePath = path.join(path.dirname(runDirectory), "sync.sqlite");
    const server = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: openStore(databasePath),
      pathOperations: {
        async unlink(pathname) {
          if (pathname === path.join(runDirectory, "bridge.sock")) {
            const error = new Error("injected public-path cleanup failure") as NodeJS.ErrnoException;
            error.code = "EACCES";
            throw error;
          }
          await unlink(pathname);
        },
      },
      onHook: async () => ({ continuationPrompt: null }),
    });

    const closing = server.close();
    expect(server.close()).toBe(closing);
    await expect(closing).rejects.toThrow(/injected public-path cleanup failure/);
    await expect(server.close()).rejects.toThrow(/injected public-path cleanup failure/);

    const replacement = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: openStore(databasePath),
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(replacement);
    expect(JSON.parse(await exchange(replacement.socketPath, requestLine()))).toEqual({ continuationPrompt: null });
  });

  it("closes a bound listener even when chmod and startup-path cleanup both fail", async () => {
    const runDirectory = await makeRunDirectory();
    await expect(
      createHookIpcServer({
        runDirectory,
        installationNonce,
        syncStore: openStore(),
        pathOperations: {
          async chmod(pathname, mode) {
            if (pathname.endsWith(".sock")) {
              const error = new Error("injected chmod failure") as NodeJS.ErrnoException;
              error.code = "EACCES";
              throw error;
            }
            await chmod(pathname, mode);
          },
          async unlink(pathname) {
            if (pathname.includes(".bridge-") && pathname.endsWith(".link")) {
              const error = new Error("injected startup cleanup failure") as NodeJS.ErrnoException;
              error.code = "EACCES";
              throw error;
            }
            await unlink(pathname);
          },
        },
        onHook: async () => ({ continuationPrompt: null }),
      }),
    ).rejects.toThrow(/injected chmod failure/);

    const leakedSocketNames = (await readdir(runDirectory)).filter((name) => name.startsWith("b-") && name.endsWith(".sock"));
    expect(leakedSocketNames).toEqual([]);
  });

  it("returns the exact first continuation for duplicate Stop delivery across daemon restart", async () => {
    const runDirectory = await makeRunDirectory();
    const databasePath = path.join(path.dirname(runDirectory), "sync.sqlite");
    const store = openStore(databasePath);
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
    store.enqueueInput({
      threadId: "thr-1",
      messageId: "msg-1",
      createdAt: 1,
      text: "next requirement",
      attachments: [],
    });
    store.enqueueInput({
      threadId: "thr-1",
      messageId: "msg-2",
      createdAt: 2,
      text: "second requirement",
      attachments: [],
    });
    const server = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: store,
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(server);

    const first = JSON.parse(await exchange(server.socketPath, requestLine())) as HookIpcResponse;
    const duplicate = JSON.parse(await exchange(server.socketPath, requestLine())) as HookIpcResponse;
    expect(first).toEqual({ continuationPrompt: "next requirement" });
    expect(duplicate).toEqual(first);

    await server.close();
    store.close();
    openStores.splice(openStores.indexOf(store), 1);

    const reopenedStore = openStore(databasePath);
    const restartedServer = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: reopenedStore,
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(restartedServer);

    const duplicateAfterRestart = JSON.parse(
      await exchange(restartedServer.socketPath, requestLine()),
    ) as HookIpcResponse;
    const nextTurn = JSON.parse(
      await exchange(restartedServer.socketPath, requestLine({ ...stopHook, turnId: "turn-2" })),
    ) as HookIpcResponse;
    expect(duplicateAfterRestart).toEqual(first);
    expect(nextTurn).toEqual({ continuationPrompt: "second requirement" });
  });

  it("retries a failed Stop handler in-process without consuming its continuation", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-1", createdAt: 1, text: "retry me", attachments: [] });
    let attempts = 0;
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      syncStore: store,
      onHook: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("first attempt failed");
        return { continuationPrompt: null };
      },
    });
    openServers.push(server);

    expect(await exchange(server.socketPath, requestLine())).toBe("");
    expect(JSON.parse(await exchange(server.socketPath, requestLine()))).toEqual({ continuationPrompt: "retry me" });
    expect(attempts).toBe(2);
  });

  it("retries an uncommitted failed Stop after daemon restart", async () => {
    const runDirectory = await makeRunDirectory();
    const databasePath = path.join(path.dirname(runDirectory), "retry.sqlite");
    const store = openStore(databasePath);
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-1", createdAt: 1, text: "after restart", attachments: [] });
    const failing = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: store,
      onHook: async () => {
        throw new Error("fail before completion");
      },
    });
    expect(await exchange(failing.socketPath, requestLine())).toBe("");
    await failing.close();
    store.close();
    openStores.splice(openStores.indexOf(store), 1);

    const restartedStore = openStore(databasePath);
    const restarted = await createHookIpcServer({
      runDirectory,
      installationNonce,
      syncStore: restartedStore,
      onHook: async () => ({ continuationPrompt: null }),
    });
    openServers.push(restarted);
    expect(JSON.parse(await exchange(restarted.socketPath, requestLine()))).toEqual({ continuationPrompt: "after restart" });
  });

  it("commits exactly one safe-point continuation for a successful null-turn Stop", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
    store.enqueueInput({
      threadId: "thr-1",
      messageId: "msg-1",
      createdAt: 1,
      text: "still queued",
      attachments: [],
    });
    let handled = 0;
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      syncStore: store,
      onHook: async () => {
        handled += 1;
        return { continuationPrompt: "handler result is not the durable continuation" };
      },
    });
    openServers.push(server);
    const nullTurnStop = { ...stopHook, turnId: null };

    expect(JSON.parse(await exchange(server.socketPath, requestLine(nullTurnStop)))).toEqual({
      continuationPrompt: "still queued",
    });
    expect(JSON.parse(await exchange(server.socketPath, requestLine(nullTurnStop)))).toEqual({
      continuationPrompt: "still queued",
    });
    expect(handled).toBe(1);
    expect(JSON.parse(await exchange(server.socketPath, requestLine(stopHook)))).toEqual({
      continuationPrompt: null,
    });
  });

  it("keeps recursive active Stops separate from the outer safe-point delivery", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-1", createdAt: 1, text: "outer continuation", attachments: [] });
    let handled = 0;
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      syncStore: store,
      onHook: async () => {
        handled += 1;
        return { continuationPrompt: null };
      },
    });
    openServers.push(server);

    expect(JSON.parse(await exchange(server.socketPath, requestLine({ ...stopHook, stopHookActive: false })))).toEqual({ continuationPrompt: "outer continuation" });
    expect(JSON.parse(await exchange(server.socketPath, requestLine({ ...stopHook, stopHookActive: true })))).toEqual({ continuationPrompt: null });
    expect(JSON.parse(await exchange(server.socketPath, requestLine({ ...stopHook, stopHookActive: true })))).toEqual({ continuationPrompt: null });
    expect(JSON.parse(await exchange(server.socketPath, requestLine({ ...stopHook, stopHookActive: false })))).toEqual({ continuationPrompt: "outer continuation" });
    expect(handled).toBe(2);
  });

  it("distinguishes null-turn Stops by their persisted content fingerprint while deduplicating the exact retry", async () => {
    const store = openStore();
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "project-1" });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-1", createdAt: 1, text: "one", attachments: [] });
    store.enqueueInput({ threadId: "thr-1", messageId: "msg-2", createdAt: 2, text: "two", attachments: [] });
    const server = await createHookIpcServer({ runDirectory: await makeRunDirectory(), installationNonce, syncStore: store, onHook: async () => ({ continuationPrompt: null }) });
    openServers.push(server);
    const first = { ...stopHook, turnId: null, lastAssistantMessage: "first null stop", hookTimestamp: 1 };
    const second = { ...stopHook, turnId: null, lastAssistantMessage: "second null stop", hookTimestamp: 2 };

    expect(JSON.parse(await exchange(server.socketPath, requestLine(first)))).toEqual({ continuationPrompt: "one" });
    expect(JSON.parse(await exchange(server.socketPath, requestLine(first)))).toEqual({ continuationPrompt: "one" });
    expect(JSON.parse(await exchange(server.socketPath, requestLine(second)))).toEqual({ continuationPrompt: "two" });
  });

  it("delivers repeated PostToolUse events without applying Stop idempotency", async () => {
    let handled = 0;
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      syncStore: openStore(),
      onHook: async () => {
        handled += 1;
        return { continuationPrompt: null };
      },
    });
    openServers.push(server);
    const postToolUse = {
      ...stopHook,
      event: "PostToolUse" as const,
      lastAssistantMessage: null,
    };

    await exchange(server.socketPath, requestLine(postToolUse));
    await exchange(server.socketPath, requestLine(postToolUse));

    expect(handled).toBe(2);
  });

  it("rejects a missing or incorrect installation nonce before invoking the hook handler", async () => {
    let handled = 0;
    const server = await createHookIpcServer({
      runDirectory: await makeRunDirectory(),
      installationNonce,
      syncStore: openStore(),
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
      syncStore: openStore(),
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
      syncStore: openStore(),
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
