import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import net from "node:net";

import { DesktopIpcFrameDecoder } from "./codex-desktop-ipc-framing.js";

type SandboxPolicy =
  | { type: "readOnly"; networkAccess: boolean }
  | { type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean }
  | { type: "dangerFullAccess" };

export interface DesktopIpcDeliveryRequest {
  threadId: string;
  text: string;
  cwd: string;
  clientUserMessageId: string;
  approvalPolicy: "untrusted" | "on-request";
  sandboxPolicy: SandboxPolicy;
  model?: string;
  effort?: string;
  serviceTier?: string;
}

export type DesktopIpcDeliveryResult =
  | { status: "sent"; turnId: string }
  | { status: "steered"; turnId: string }
  | { status: "rejected"; reason: string }
  | { status: "accepted" }
  | { status: "retryable" }
  | { status: "ambiguous" };

export type DesktopIpcInterruptResult =
  | { status: "interrupted"; turnId: string }
  | { status: "stale" | "retryable" | "ambiguous" };

export interface DesktopRouterResponse {
  resultType: "success" | "error";
  result?: unknown;
  error?: string;
  handledByClientId?: string;
}

export type DesktopIpcRequest = (
  method: string,
  params: unknown,
  options?: { targetClientId?: string; version?: number },
) => Promise<DesktopRouterResponse>;

interface RecordValue { [key: string]: unknown }

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nestedString(value: unknown, keys: string[]): string | null {
  let current = value;
  for (const key of keys) {
    if (!isRecord(current)) return null;
    current = current[key];
  }
  return typeof current === "string" && current.length > 0 ? current : null;
}

function noActiveTurn(error: string | undefined): boolean {
  return typeof error === "string" && /(?:does not have|without|no) an? active turn|no active turn|active turn already ended|is not being streamed/i.test(error);
}

function definitelyNotIssued(error: string | undefined): boolean {
  return error === "no-client-found" || error === "no-handler-for-request" || error === "request-version-mismatch";
}

function thrownAfterIssue(error: unknown): boolean {
  return isRecord(error) && error.issued === true;
}

export class CodexDesktopIpcDelivery {
  readonly #request: DesktopIpcRequest;
  readonly #hostId: string;

  constructor(options: { request?: DesktopIpcRequest; socketPath?: string; hostId?: string } = {}) {
    const socketPath = options.socketPath ?? path.join(homedir(), ".codex", "ipc", "ipc.sock");
    this.#request = options.request ?? ((method, params, requestOptions) => requestDesktopRouter(socketPath, method, params, requestOptions));
    this.#hostId = options.hostId ?? "local";
  }

  async interrupt(threadId: string, expectedTurnId: string): Promise<DesktopIpcInterruptResult> {
    let targetClientId: string;
    try {
      const owner = await this.#request("thread-owner-discovery", {
        hostId: this.#hostId,
        conversationId: threadId,
      });
      if (owner.resultType !== "success" || typeof owner.handledByClientId !== "string" || owner.handledByClientId.length === 0) {
        return { status: "retryable" };
      }
      targetClientId = owner.handledByClientId;
    } catch {
      return { status: "retryable" };
    }

    try {
      const interrupted = await this.#request("thread-follower-interrupt-turn", {
        conversationId: threadId,
        mode: "user-stop",
        expectedTurnId,
      }, { targetClientId, version: 4 });
      if (interrupted.resultType !== "success") {
        if (noActiveTurn(interrupted.error)) return { status: "stale" };
        return definitelyNotIssued(interrupted.error) ? { status: "retryable" } : { status: "ambiguous" };
      }
      const interruptedTurnId = nestedString(interrupted.result, ["interruptedTurnId"]);
      return interruptedTurnId === expectedTurnId
        ? { status: "interrupted", turnId: interruptedTurnId }
        : { status: "stale" };
    } catch (error) {
      return thrownAfterIssue(error) ? { status: "ambiguous" } : { status: "retryable" };
    }
  }

  async send(input: DesktopIpcDeliveryRequest): Promise<DesktopIpcDeliveryResult> {
    const userInput = [{ type: "text" as const, text: input.text, text_elements: [] as [] }];
    let targetClientId: string;
    try {
      const owner = await this.#request("thread-owner-discovery", {
        hostId: this.#hostId,
        conversationId: input.threadId,
      });
      if (owner.resultType !== "success" || typeof owner.handledByClientId !== "string" || owner.handledByClientId.length === 0) {
        return { status: "retryable" };
      }
      targetClientId = owner.handledByClientId;
    } catch {
      return { status: "retryable" };
    }
    try {
      const steered = await this.#request("thread-follower-steer-turn", {
        conversationId: input.threadId,
        input: userInput,
        restoreMessage: {
          id: input.clientUserMessageId,
          text: input.text,
          cwd: input.cwd,
          createdAt: Date.now(),
          context: {
            prompt: input.text,
            workspaceRoots: [input.cwd],
            collaborationMode: null,
            commentAttachments: [],
          },
        },
        attachments: [],
        clientUserMessageId: input.clientUserMessageId,
      }, { targetClientId });
      if (steered.resultType === "success") {
        const turnId = nestedString(steered.result, ["turnId"]);
        if (turnId !== null) return { status: "sent", turnId };
        return { status: "accepted" };
      }
      if (!noActiveTurn(steered.error)) {
        return definitelyNotIssued(steered.error) ? { status: "retryable" } : { status: "ambiguous" };
      }

      const turnStartRequest = {
        input: userInput,
        clientUserMessageId: input.clientUserMessageId,
        cwd: input.cwd,
        approvalPolicy: input.approvalPolicy,
        sandboxPolicy: input.sandboxPolicy,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(input.serviceTier === undefined ? {} : { serviceTier: input.serviceTier }),
      };
      let started = await this.#request("thread-follower-start-turn", {
        conversationId: input.threadId,
        turnStart: {
          request: {
            threadId: input.threadId,
            ...turnStartRequest,
          },
          context: {
            attachments: [],
            commentAttachments: [],
            mcpAppModelContextAttachments: [],
          },
        },
      }, { targetClientId, version: 2 });
      if (started.resultType === "error" && definitelyNotIssued(started.error)) {
        started = await this.#request("thread-follower-start-turn", {
        conversationId: input.threadId,
        turnStartParams: {
          ...turnStartRequest,
        },
        mcpAppModelContextAttachments: [],
        }, { targetClientId, version: 1 });
      }
      if (started.resultType === "success") {
        const turnId = nestedString(started.result, ["result", "turn", "id"])
          ?? nestedString(started.result, ["turn", "id"]);
        return turnId === null ? { status: "ambiguous" } : { status: "sent", turnId };
      }
      return definitelyNotIssued(started.error) ? { status: "retryable" } : { status: "ambiguous" };
    } catch (error) {
      return thrownAfterIssue(error) ? { status: "ambiguous" } : { status: "retryable" };
    }
  }
}

export class DesktopIpcTransportError extends Error {
  readonly issued: boolean;

  constructor(message: string, issued: boolean) {
    super(message);
    this.name = "DesktopIpcTransportError";
    this.issued = issued;
  }
}

export async function requestDesktopRouter(
  socketPath: string,
  method: string,
  params: unknown,
  options: { targetClientId?: string; version?: number } = {},
): Promise<DesktopRouterResponse> {
  const metadata = await lstat(socketPath).catch(() => null);
  if (metadata === null || !metadata.isSocket() || (typeof process.getuid === "function" && metadata.uid !== process.getuid())) {
    throw new DesktopIpcTransportError("desktop IPC socket unavailable", false);
  }
  const parent = await lstat(path.dirname(socketPath)).catch(() => null);
  if (parent === null || !parent.isDirectory() || (typeof process.getuid === "function" && parent.uid !== process.getuid()) || (parent.mode & 0o022) !== 0) {
    throw new DesktopIpcTransportError("desktop IPC directory is not private", false);
  }

  return new Promise<DesktopRouterResponse>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const initializeRequestId = randomUUID();
    const requestId = randomUUID();
    let initializedClientId: string | null = null;
    let issued = false;
    let settled = false;
    const timer = setTimeout(() => finishReject(new DesktopIpcTransportError("desktop IPC request timed out", issued)), 6_000);
    timer.unref();

    const finishResolve = (response: DesktopRouterResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(response);
    };
    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const write = (message: unknown): void => {
      const body = Buffer.from(JSON.stringify(message));
      const frame = Buffer.allocUnsafe(body.length + 4);
      frame.writeUInt32LE(body.length, 0);
      body.copy(frame, 4);
      socket.write(frame);
    };

    socket.once("connect", () => {
      write({ type: "request", requestId: initializeRequestId, version: 0, method: "initialize", params: { clientType: "codex-feishu-sync" } });
    });
    const decoder = new DesktopIpcFrameDecoder(1_048_576, (message) => {
        if (settled) return;
        if (!isRecord(message) || message.type !== "response" || typeof message.requestId !== "string") return;
        if (message.requestId === initializeRequestId) {
          initializedClientId = nestedString(message, ["result", "clientId"]);
          if (message.resultType !== "success" || initializedClientId === null) {
            finishReject(new DesktopIpcTransportError("desktop IPC initialization failed", false));
            return;
          }
          issued = true;
          write({
            type: "request",
            requestId,
            sourceClientId: initializedClientId,
            ...(options.targetClientId === undefined ? {} : { targetClientId: options.targetClientId }),
            version: options.version ?? 1,
            method,
            params,
            timeoutMs: 5_000,
          });
          return;
        }
        if (message.requestId === requestId) {
          finishResolve({
            resultType: message.resultType === "success" ? "success" : "error",
            ...(message.result !== undefined ? { result: message.result } : {}),
            ...(typeof message.error === "string" ? { error: message.error } : {}),
            ...(typeof message.handledByClientId === "string" ? { handledByClientId: message.handledByClientId } : {}),
          });
          return;
        }
    });
    socket.on("data", (chunk) => {
      try {
        decoder.push(Buffer.from(chunk));
      } catch (error) {
        finishReject(new DesktopIpcTransportError(error instanceof Error ? error.message : "invalid desktop IPC frame", issued));
      }
    });
    socket.once("error", (error) => finishReject(new DesktopIpcTransportError(error.message, issued)));
    socket.once("close", () => {
      if (!settled) finishReject(new DesktopIpcTransportError("desktop IPC connection closed", issued));
    });
  });
}
