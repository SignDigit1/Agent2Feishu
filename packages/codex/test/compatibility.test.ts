import { describe, expect, it, vi } from "vitest";

import { probeCompatibility } from "../src/compatibility.js";
import type { ThreadListParams } from "../src/generated/v2/ThreadListParams.js";
import { makeThread } from "./fake-jsonl-process.js";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

describe("probeCompatibility", () => {
  it("reports full mode after read-only list and read requests succeed", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const desktopThread = makeThread();
    let inspectedThreadId: string | null = null;
    const report = await probeCompatibility({
      appServer: {
        async listThreads(params: ThreadListParams) {
          calls.push({ method: "thread/list", params });
          return { data: [desktopThread], nextCursor: null, backwardsCursor: null };
        },
        async readThread(threadId: string, includeTurns: boolean) {
          calls.push({ method: "thread/read", params: { threadId, includeTurns } });
          return { thread: desktopThread };
        },
      },
      codexVersion: "codex-cli 0.147.0-alpha.6.5",
      onDesktopThreadRead(thread) {
        inspectedThreadId = thread.id;
      },
    });

    expect(report).toEqual({
      mode: "full",
      codexVersion: "codex-cli 0.147.0-alpha.6.5",
      canListDesktopThreads: true,
      canReadDesktopThread: true,
      missingMethods: [],
    });
    expect(calls).toEqual([
      {
        method: "thread/list",
        params: { archived: false, limit: 100, sourceKinds: ["vscode"], useStateDbOnly: true },
      },
      { method: "thread/read", params: { threadId: "thr-1", includeTurns: false } },
    ]);
    expect(inspectedThreadId).toBe("thr-1");
  });

  it("stops after a missing list method without attempting any read or turn creation", async () => {
    const calls: string[] = [];
    const report = await probeCompatibility({
      appServer: {
        async listThreads() {
          calls.push("thread/list");
          throw new Error("Method not found");
        },
        async readThread() {
          calls.push("thread/read");
          throw new Error("must not run");
        },
      },
      codexVersion: "codex-cli old",
    });

    expect(report).toEqual({
      mode: "outbound-only",
      codexVersion: "codex-cli old",
      canListDesktopThreads: false,
      canReadDesktopThread: false,
      missingMethods: ["thread/list", "thread/read"],
    });
    expect(calls).toEqual(["thread/list"]);
  });

  it("reports outbound-only when thread/read is unavailable", async () => {
    const report = await probeCompatibility({
      appServer: {
        async listThreads() {
          return { data: [makeThread()], nextCursor: null, backwardsCursor: null };
        },
        async readThread() {
          throw new Error("Method not found");
        },
      },
      codexVersion: "codex-cli old",
    });

    expect(report).toEqual({
      mode: "outbound-only",
      codexVersion: "codex-cli old",
      canListDesktopThreads: true,
      canReadDesktopThread: false,
      missingMethods: ["thread/read"],
    });
  });

  it("checks archived desktop threads when no active desktop thread exists", async () => {
    const listParams: ThreadListParams[] = [];
    const archivedThread = makeThread({ id: "thr-archived" });
    const report = await probeCompatibility({
      appServer: {
        async listThreads(params) {
          listParams.push(params);
          return {
            data: params.archived ? [archivedThread] : [],
            nextCursor: null,
            backwardsCursor: null,
          };
        },
        async readThread() {
          return { thread: archivedThread };
        },
      },
      codexVersion: "codex-cli current",
    });

    expect(report.mode).toBe("full");
    expect(listParams).toEqual([
      { archived: false, limit: 100, sourceKinds: ["vscode"], useStateDbOnly: true },
      { archived: true, limit: 100, sourceKinds: ["vscode"], useStateDbOnly: true },
    ]);
  });

  it("bounds Codex version discovery and clears its timer", async () => {
    vi.useFakeTimers();
    try {
      const desktopThread = makeThread();
      const probing = probeCompatibility({
        appServer: {
          async listThreads() {
            return { data: [desktopThread], nextCursor: null, backwardsCursor: null };
          },
          async readThread() {
            return { thread: desktopThread };
          },
        },
        resolveCodexVersion: async () => new Promise<string>(() => {}),
        versionTimeoutMs: 25,
      });

      await vi.advanceTimersByTimeAsync(25);
      const report = await probing;

      expect(report).toMatchObject({ mode: "full", codexVersion: "unknown" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports list as missing when thread/list exceeds its deadline", async () => {
    vi.useFakeTimers();
    try {
      const list = deferred<{
        data: ReturnType<typeof makeThread>[];
        nextCursor: null;
        backwardsCursor: null;
      }>();
      const desktopThread = makeThread();
      const probing = probeCompatibility({
        appServer: {
          async listThreads() {
            return list.promise;
          },
          async readThread() {
            return { thread: desktopThread };
          },
        },
        codexVersion: "codex-cli current",
        operationTimeoutMs: 25,
      });

      await vi.advanceTimersByTimeAsync(25);
      list.resolve({ data: [desktopThread], nextCursor: null, backwardsCursor: null });
      const report = await probing;

      expect(report).toEqual({
        mode: "outbound-only",
        codexVersion: "codex-cli current",
        canListDesktopThreads: false,
        canReadDesktopThread: false,
        missingMethods: ["thread/list", "thread/read"],
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports read as missing when thread/read exceeds its deadline", async () => {
    vi.useFakeTimers();
    try {
      const read = deferred<{ thread: ReturnType<typeof makeThread> }>();
      const desktopThread = makeThread();
      const probing = probeCompatibility({
        appServer: {
          async listThreads() {
            return { data: [desktopThread], nextCursor: null, backwardsCursor: null };
          },
          async readThread() {
            return read.promise;
          },
        },
        codexVersion: "codex-cli current",
        operationTimeoutMs: 25,
      });

      await vi.advanceTimersByTimeAsync(25);
      read.resolve({ thread: desktopThread });
      const report = await probing;

      expect(report).toEqual({
        mode: "outbound-only",
        codexVersion: "codex-cli current",
        canListDesktopThreads: true,
        canReadDesktopThread: false,
        missingMethods: ["thread/read"],
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops an owned App Server when a compatibility operation times out", async () => {
    vi.useFakeTimers();
    try {
      const list = deferred<{
        data: ReturnType<typeof makeThread>[];
        nextCursor: null;
        backwardsCursor: null;
      }>();
      const desktopThread = makeThread();
      let stopCount = 0;
      const probing = probeCompatibility({
        codexVersion: "codex-cli current",
        operationTimeoutMs: 25,
        async startAppServer() {
          return {
            async listThreads() {
              return list.promise;
            },
            async readThread() {
              return { thread: desktopThread };
            },
            stop() {
              stopCount += 1;
            },
          };
        },
      });

      await vi.advanceTimersByTimeAsync(25);
      list.resolve({ data: [desktopThread], nextCursor: null, backwardsCursor: null });
      const report = await probing;

      expect(report.missingMethods).toEqual(["thread/list", "thread/read"]);
      expect(stopCount).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the same custom Codex command for version discovery and App Server startup", async () => {
    const commands: string[] = [];
    const desktopThread = makeThread();
    const report = await probeCompatibility({
      codexCommand: "custom-codex",
      async resolveCodexVersion(command) {
        commands.push(`version:${command}`);
        return "custom-codex 1.2.3";
      },
      async startAppServer(options) {
        commands.push(`app-server:${options.command}`);
        return {
          async listThreads() {
            return { data: [desktopThread], nextCursor: null, backwardsCursor: null };
          },
          async readThread() {
            return { thread: desktopThread };
          },
        };
      },
    });

    expect(report).toMatchObject({ mode: "full", codexVersion: "custom-codex 1.2.3" });
    expect(commands).toEqual(["version:custom-codex", "app-server:custom-codex"]);
  });
});
