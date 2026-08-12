import { describe, expect, it } from "vitest";

import { probeCompatibility } from "../src/compatibility.js";
import type { ThreadListParams } from "../src/generated/v2/ThreadListParams.js";
import { makeThread } from "./fake-jsonl-process.js";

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
});
