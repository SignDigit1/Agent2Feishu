import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { CodexAppServer } from "./app-server.js";
import type { Thread } from "./generated/v2/Thread.js";
import type { ThreadListParams } from "./generated/v2/ThreadListParams.js";
import type { ThreadListResponse } from "./generated/v2/ThreadListResponse.js";
import type { ThreadReadResponse } from "./generated/v2/ThreadReadResponse.js";

const execFileAsync = promisify(execFile);
const DEFAULT_VERSION_TIMEOUT_MS = 3_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;

export interface CompatibilityReport {
  mode: "full" | "outbound-only";
  codexVersion: string;
  canListDesktopThreads: boolean;
  canReadDesktopThread: boolean;
  missingMethods: string[];
}

export interface CompatibilityAppServer {
  listThreads(params: ThreadListParams): Promise<ThreadListResponse>;
  readThread(threadId: string, includeTurns: boolean): Promise<ThreadReadResponse>;
  stop?(): void;
}

export interface ProbeCompatibilityOptions {
  appServer?: CompatibilityAppServer;
  codexCommand?: string;
  codexVersion?: string;
  initializeTimeoutMs?: number;
  operationTimeoutMs?: number;
  versionTimeoutMs?: number;
  onDesktopThreadRead?(thread: Thread): void;
  resolveCodexVersion?(command: string, timeoutMs: number): Promise<string>;
  startAppServer?(options: { command: string; initializeTimeoutMs?: number }): Promise<CompatibilityAppServer>;
}

export async function probeCompatibility(
  options: ProbeCompatibilityOptions = {},
): Promise<CompatibilityReport> {
  const codexCommand = options.codexCommand ?? "codex";
  const versionTimeoutMs = options.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  const codexVersion = (
    options.codexVersion ??
    (await resolveVersion(
      options.resolveCodexVersion ?? readCodexVersion,
      codexCommand,
      versionTimeoutMs,
    ))
  ).trim();
  let appServer = options.appServer;
  let ownsAppServer = false;

  if (appServer === undefined) {
    try {
      appServer = await (options.startAppServer ?? ((startOptions) => CodexAppServer.start(startOptions)))({
        command: codexCommand,
        initializeTimeoutMs: options.initializeTimeoutMs,
      });
      ownsAppServer = true;
    } catch {
      return outboundOnlyReport(codexVersion, false, ["thread/list", "thread/read"]);
    }
  }

  try {
    const baseParams: Omit<ThreadListParams, "archived"> = {
      limit: 100,
      sourceKinds: ["vscode"],
      useStateDbOnly: true,
    };
    let listed: ThreadListResponse;
    try {
      listed = await withDeadline(
        appServer.listThreads({ ...baseParams, archived: false }),
        operationTimeoutMs,
        "thread/list",
      );
    } catch {
      return outboundOnlyReport(codexVersion, false, ["thread/list", "thread/read"]);
    }

    let desktopThread = findDesktopThread(listed);
    if (desktopThread === undefined) {
      try {
        desktopThread = findDesktopThread(
          await withDeadline(
            appServer.listThreads({ ...baseParams, archived: true }),
            operationTimeoutMs,
            "thread/list",
          ),
        );
      } catch {
        // A successful active list already proves thread/list compatibility.
      }
    }

    if (desktopThread === undefined) {
      return outboundOnlyReport(codexVersion, true, ["thread/read"]);
    }

    try {
      const response = await withDeadline(
        appServer.readThread(desktopThread.id, false),
        operationTimeoutMs,
        "thread/read",
      );
      if (!isReadableDesktopThread(response.thread, desktopThread.id)) {
        return outboundOnlyReport(codexVersion, true, ["thread/read"]);
      }
      options.onDesktopThreadRead?.(response.thread);
    } catch {
      return outboundOnlyReport(codexVersion, true, ["thread/read"]);
    }

    return {
      mode: "full",
      codexVersion,
      canListDesktopThreads: true,
      canReadDesktopThread: true,
      missingMethods: [],
    };
  } finally {
    if (ownsAppServer) {
      appServer.stop?.();
    }
  }
}

async function resolveVersion(
  resolver: (command: string, timeoutMs: number) => Promise<string>,
  command: string,
  timeoutMs: number,
): Promise<string> {
  try {
    return await withDeadline(resolver(command, timeoutMs), timeoutMs, "codex --version");
  } catch {
    return "unknown";
  }
}

async function readCodexVersion(command: string, timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, ["--version"], { timeout: timeoutMs });
    return stdout.trim();
  } catch {
    return "unknown";
  }
}

function withDeadline<T>(operation: Promise<T>, timeoutMs: number, method: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${method} timed out after ${timeoutMs} ms`)), timeoutMs);
    timer.unref();
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function findDesktopThread(response: ThreadListResponse): Thread | undefined {
  return response.data.find((thread) => thread.source === "vscode");
}

function isReadableDesktopThread(thread: Thread, expectedId: string): boolean {
  return (
    thread.id === expectedId &&
    thread.source === "vscode" &&
    typeof thread.cwd === "string" &&
    (thread.name === null || typeof thread.name === "string")
  );
}

function outboundOnlyReport(
  codexVersion: string,
  canListDesktopThreads: boolean,
  missingMethods: string[],
): CompatibilityReport {
  return {
    mode: "outbound-only",
    codexVersion,
    canListDesktopThreads,
    canReadDesktopThread: false,
    missingMethods,
  };
}
