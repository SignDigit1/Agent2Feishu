import type { RequestId } from "./generated/RequestId.js";

export const JSONL_MAX_LINE_BYTES = 32 * 1024 * 1024;

export interface JsonlProcess {
  readonly stdin: {
    write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void): unknown;
    on?(event: "error" | "close", listener: (error?: Error) => void): unknown;
  };
  readonly stdout: {
    on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
    on(event: "end" | "close", listener: () => void): unknown;
    on(event: "error", listener: (error: Error) => void): unknown;
  };
  readonly stderr?: {
    resume?(): unknown;
  };
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill?(signal?: NodeJS.Signals | number): boolean;
}

export interface JsonRpcInboundMethod {
  id?: RequestId;
  method: string;
  params?: unknown;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(error: JsonRpcErrorBody) {
    super(error.message);
    this.name = "JsonRpcError";
    this.code = error.code;
    this.data = error.data;
  }
}

export class JsonRpcProtocolError extends Error {
  readonly maxLineBytes: number;

  constructor(message: string) {
    super(message);
    this.name = "JsonRpcProtocolError";
    this.maxLineBytes = JSONL_MAX_LINE_BYTES;
  }
}

/** A response could not be constructed or handed to stdin, so retry is safe. */
export class JsonRpcWriteDeterministicError extends Error {
  readonly code = "json_rpc_write_deterministic";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "JsonRpcWriteDeterministicError";
  }
}

/** A write was attempted, but stream/process termination makes delivery unknowable. */
export class JsonRpcWriteAmbiguousError extends Error {
  readonly code = "json_rpc_write_ambiguous";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "JsonRpcWriteAmbiguousError";
  }
}

interface PendingWrite {
  fail(error: Error): void;
  attempted: boolean;
}

export class JsonRpcClient {
  private nextRequestId = 1;
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly notificationListeners = new Set<(notification: JsonRpcInboundMethod) => void>();
  private partialChunks: Buffer[] = [];
  private partialBytes = 0;
  private discardingOversizeLine = false;
  private terminalError: Error | null = null;
  private readonly pendingWrites = new Set<PendingWrite>();

  constructor(private readonly process: JsonlProcess) {
    process.stdout.on("data", (chunk) => this.receiveChunk(chunk));
    process.stdout.on("error", (error) => this.close(error));
    process.stdout.on("end", () => this.closeStdout("ended"));
    process.stdout.on("close", () => this.closeStdout("closed"));
    process.stdin.on?.("error", (error) => this.close(error ?? new Error("Codex App Server stdin error")));
    process.stdin.on?.("close", () => this.close(new Error("Codex App Server stdin closed")));
    process.on("error", (error) => this.close(error));
    process.on("exit", (code, signal) => {
      const detail = signal === null ? `code ${String(code)}` : `signal ${signal}`;
      this.close(new Error(`Codex App Server exited with ${detail}`));
    });
  }

  request<Result>(method: string, params?: unknown): Promise<Result> {
    if (this.terminalError !== null) {
      return Promise.reject(this.terminalError);
    }

    const id = this.nextRequestId++;
    return new Promise<Result>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as Result),
        reject,
      });

      try {
        this.writeMessage(params === undefined ? { id, method } : { id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(asError(error));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.assertOpen();
    this.writeMessage(params === undefined ? { method } : { method, params });
  }

  respond(id: RequestId, result: unknown): void {
    this.assertOpen();
    this.writeMessage({ id, result });
  }

  /** Resolves only when Node's Writable callback confirms the bytes were accepted. */
  respondAsync(id: RequestId, result: unknown, timeoutMs = 10_000): Promise<void> {
    if (!isRequestId(id)) return Promise.reject(new JsonRpcWriteDeterministicError("Invalid JSON-RPC response id"));
    if (this.terminalError !== null) return Promise.reject(new JsonRpcWriteDeterministicError("Codex App Server is closed", { cause: this.terminalError }));
    return this.writeMessageAsync({ id, result }, timeoutMs);
  }

  onNotification(listener: (notification: JsonRpcInboundMethod) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  private writeMessage(message: object): void {
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private writeMessageAsync(message: object, timeoutMs: number): Promise<void> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new JsonRpcWriteDeterministicError("Invalid JSON-RPC write timeout"));
    let payload: string;
    try {
      payload = `${JSON.stringify(message)}\n`;
    } catch (error) {
      return Promise.reject(new JsonRpcWriteDeterministicError("Could not serialize JSON-RPC response", { cause: error }));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let entry: PendingWrite;
      const settle = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        this.pendingWrites.delete(entry);
        if (error !== undefined && error !== null) reject(error);
        else resolve();
      };
      entry = {
        attempted: false,
        fail: (error) => settle(new JsonRpcWriteAmbiguousError("Codex App Server response write outcome is unknown", { cause: error })),
      };
      this.pendingWrites.add(entry);
      timer = setTimeout(() => {
        settle(new JsonRpcWriteAmbiguousError(`Codex App Server response write timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref();
      try {
        entry.attempted = true;
        this.process.stdin.write(payload, (error) => {
          if (error !== undefined && error !== null) {
            settle(new JsonRpcWriteAmbiguousError("Codex App Server stdin callback failed", { cause: error }));
            return;
          }
          settle();
        });
      } catch (error) {
        entry.attempted = false;
        settle(new JsonRpcWriteDeterministicError("Codex App Server stdin rejected response before write", { cause: error }));
      }
    });
  }

  private assertOpen(): void {
    if (this.terminalError !== null) {
      throw this.terminalError;
    }
  }

  private receiveChunk(chunk: string | Uint8Array): void {
    if (this.terminalError !== null) {
      return;
    }

    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    let offset = 0;

    while (offset < bytes.length && this.terminalError === null) {
      const newline = bytes.indexOf(0x0a, offset);
      if (this.discardingOversizeLine) {
        if (newline === -1) return;
        this.discardingOversizeLine = false;
        offset = newline + 1;
        continue;
      }
      const end = newline === -1 ? bytes.length : newline;
      const segment = bytes.subarray(offset, end);

      if (this.partialBytes + segment.length > JSONL_MAX_LINE_BYTES) {
        const prefix = this.partialChunks.length > 0
          ? this.partialChunks[0]!.subarray(0, 512).toString("utf8")
          : segment.subarray(0, 512).toString("utf8");
        const requestId = responseIdFromPrefix(prefix);
        const error = new JsonRpcProtocolError(`Codex App Server JSONL response exceeds ${JSONL_MAX_LINE_BYTES} bytes`);
        if (requestId !== null) {
          this.pending.get(requestId)?.reject(error);
          this.pending.delete(requestId);
        }
        this.partialChunks = [];
        this.partialBytes = 0;
        if (newline === -1) {
          this.discardingOversizeLine = true;
          return;
        }
        offset = newline + 1;
        continue;
      }

      if (segment.length > 0) {
        this.partialChunks.push(segment);
        this.partialBytes += segment.length;
      }

      if (newline === -1) {
        return;
      }

      const line = this.partialBytes === 0 ? Buffer.alloc(0) : Buffer.concat(this.partialChunks, this.partialBytes);
      this.partialChunks = [];
      this.partialBytes = 0;
      this.receiveLine(line);
      offset = newline + 1;
    }
  }

  private receiveLine(line: Buffer): void {
    const content = line.at(-1) === 0x0d ? line.subarray(0, -1) : line;
    if (content.length === 0) {
      return;
    }

    let message: unknown;
    try {
      message = JSON.parse(content.toString("utf8"));
    } catch (error) {
      this.close(new JsonRpcProtocolError(`Invalid JSONL from Codex App Server: ${asError(error).message}`));
      return;
    }

    if (!isRecord(message)) {
      this.close(new JsonRpcProtocolError("Codex App Server emitted a non-object JSONL message"));
      return;
    }

    if (typeof message.method === "string") {
      if (hasOwn(message, "id") && !isRequestId(message.id)) {
        this.close(new JsonRpcProtocolError("Codex App Server method call has an invalid id"));
        return;
      }
      const notification: JsonRpcInboundMethod = {
        method: message.method,
        ...(message.params === undefined ? {} : { params: message.params }),
        ...(isRequestId(message.id) ? { id: message.id } : {}),
      };
      for (const listener of this.notificationListeners) {
        listener(notification);
      }
      return;
    }

    if (!isRequestId(message.id)) {
      this.close(new JsonRpcProtocolError("Codex App Server response has an invalid or missing id"));
      return;
    }

    const hasResult = hasOwn(message, "result");
    const hasError = hasOwn(message, "error");
    let responseError: JsonRpcErrorBody | undefined;
    if (hasError && isJsonRpcErrorBody(message.error)) {
      responseError = message.error;
    }
    if (hasResult === hasError || (hasError && responseError === undefined)) {
      this.close(
        new JsonRpcProtocolError(
          "Codex App Server response must contain exactly one valid result or error",
        ),
      );
      return;
    }

    const pending = this.pending.get(message.id);
    if (pending === undefined) {
      return;
    }
    this.pending.delete(message.id);

    if (responseError !== undefined) {
      pending.reject(new JsonRpcError(responseError));
      return;
    }
    pending.resolve(message.result);
  }

  private closeStdout(state: "ended" | "closed"): void {
    if (this.partialBytes > 0) {
      this.close(
        new JsonRpcProtocolError(
          `Codex App Server stdout ${state} with an incomplete JSONL line`,
        ),
      );
      return;
    }
    this.close(new Error(`Codex App Server stdout ${state}`));
  }

  private close(error: Error): void {
    if (this.terminalError !== null) {
      return;
    }
    this.terminalError = error;
    for (const pendingWrite of this.pendingWrites) {
      pendingWrite.fail(pendingWrite.attempted ? error : new JsonRpcWriteDeterministicError("Codex App Server closed before response write", { cause: error }));
    }
    this.pendingWrites.clear();
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    this.partialChunks = [];
    this.partialBytes = 0;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function responseIdFromPrefix(prefix: string): RequestId | null {
  const match = /["']id["']\s*:\s*(?:"([^"]+)"|(\d+))/u.exec(prefix);
  if (match?.[1] !== undefined) return match[1];
  if (match?.[2] !== undefined) return Number(match[2]);
  return null;
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || typeof value === "number";
}

function isJsonRpcErrorBody(value: unknown): value is JsonRpcErrorBody {
  return (
    isRecord(value) &&
    typeof value.code === "number" &&
    typeof value.message === "string"
  );
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
