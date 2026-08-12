import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { CodexAppServer } from "./app-server.js";
import type { Thread } from "./generated/v2/Thread.js";
import type { ThreadListParams } from "./generated/v2/ThreadListParams.js";
import type { ThreadListResponse } from "./generated/v2/ThreadListResponse.js";
import type { ThreadReadResponse } from "./generated/v2/ThreadReadResponse.js";

const execFileAsync = promisify(execFile);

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
  onDesktopThreadRead?(thread: Thread): void;
  startAppServer?(): Promise<CompatibilityAppServer>;
}

export async function probeCompatibility(
  options: ProbeCompatibilityOptions = {},
): Promise<CompatibilityReport> {
  const codexVersion = (options.codexVersion ?? (await readCodexVersion(options.codexCommand))).trim();
  let appServer = options.appServer;
  let ownsAppServer = false;

  if (appServer === undefined) {
    try {
      appServer = await (options.startAppServer ?? (() => CodexAppServer.start()))();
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
      listed = await appServer.listThreads({ ...baseParams, archived: false });
    } catch {
      return outboundOnlyReport(codexVersion, false, ["thread/list", "thread/read"]);
    }

    let desktopThread = findDesktopThread(listed);
    if (desktopThread === undefined) {
      try {
        desktopThread = findDesktopThread(
          await appServer.listThreads({ ...baseParams, archived: true }),
        );
      } catch {
        // A successful active list already proves thread/list compatibility.
      }
    }

    if (desktopThread === undefined) {
      return outboundOnlyReport(codexVersion, true, ["thread/read"]);
    }

    try {
      const response = await appServer.readThread(desktopThread.id, false);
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

async function readCodexVersion(command = "codex"): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, ["--version"]);
    return stdout.trim();
  } catch {
    return "unknown";
  }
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
