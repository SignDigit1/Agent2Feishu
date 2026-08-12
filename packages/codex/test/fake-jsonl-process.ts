import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type { SessionSource } from "../src/generated/SessionSource.js";
import type { Thread } from "../src/generated/v2/Thread.js";

export class FakeJsonlProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly writes: string[] = [];
  readonly stdin = {
    write: (chunk: string | Uint8Array, callback?: (error?: Error | null) => void): boolean => {
      this.writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      queueMicrotask(() => callback?.());
      return true;
    },
  };
  killed = false;

  constructor() {
    super();
    // Keep deliberately injected stream errors observable without making the
    // test process itself treat a missing production listener as unhandled.
    this.stdout.on("error", () => {});
  }

  emitLine(message: unknown): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  emitRaw(chunk: string | Uint8Array): void {
    this.stdout.write(chunk);
  }

  sentMessages(): Array<Record<string, unknown>> {
    return this.writes.flatMap((write) =>
      write
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
  }

  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

export function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thr-1",
    sessionId: "session-1",
    forkedFromId: null,
    parentThreadId: null,
    preview: "desktop task",
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    modelProvider: "openai",
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    recencyAt: 1_700_000_100,
    status: { type: "idle" },
    path: null,
    cwd: "/repo",
    cliVersion: "0.147.0-alpha.6.5",
    source: "vscode" satisfies SessionSource,
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: "Desktop task",
    turns: [],
    ...overrides,
  };
}
