import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";

import {
  JSONL_MAX_LINE_BYTES,
  JsonRpcClient,
  JsonRpcError,
  JsonRpcProtocolError,
  JsonRpcWriteAmbiguousError,
  JsonRpcWriteDeterministicError,
} from "../src/json-rpc-client.js";
import { FakeJsonlProcess } from "./fake-jsonl-process.js";

describe("JsonRpcClient", () => {
  it("resolves respondAsync only after stdin's asynchronous write callback succeeds", async () => {
    // Break caught: treating stream.write() queuing/backpressure as a written JSON-RPC approval response.
    const fake = new FakeJsonlProcess();
    const stdin = new EventEmitter() as EventEmitter & { write(chunk: string, callback: (error?: Error | null) => void): boolean };
    const writes: string[] = [];
    stdin.write = (chunk, callback) => {
      writes.push(chunk);
      queueMicrotask(() => callback());
      return false;
    };
    Object.assign(fake, { stdin });
    const client = new JsonRpcClient(fake);

    const written = client.respondAsync("approval-async", { decision: "accept" }, 100);
    expect(writes).toHaveLength(1);
    await expect(written).resolves.toBeUndefined();
  });

  it("rejects respondAsync when an async stdin callback reports EPIPE", async () => {
    // Break caught: a failed async stream write being represented as a successful approval response.
    const fake = new FakeJsonlProcess();
    const stdin = new EventEmitter() as EventEmitter & { write(chunk: string, callback: (error?: Error | null) => void): boolean };
    stdin.write = (_chunk, callback) => {
      queueMicrotask(() => callback(Object.assign(new Error("broken pipe"), { code: "EPIPE" })));
      return false;
    };
    Object.assign(fake, { stdin });
    const client = new JsonRpcClient(fake);

    await expect(client.respondAsync("approval-async", { decision: "accept" }, 100)).rejects.toBeInstanceOf(JsonRpcWriteAmbiguousError);
  });

  it.each(["stdin close", "stdout close", "process exit"])("marks an attempted response write ambiguous after %s", async (event) => {
    // Break caught: a transport teardown after write() being retried as if no authorization could have reached App Server.
    const fake = new FakeJsonlProcess();
    const stdin = new EventEmitter() as EventEmitter & { write(chunk: string, callback: (error?: Error | null) => void): boolean };
    stdin.write = () => false;
    Object.assign(fake, { stdin });
    const client = new JsonRpcClient(fake);
    const pending = client.respondAsync("approval-close", { decision: "accept" }, 100);
    if (event === "stdin close") stdin.emit("close");
    else if (event === "stdout close") fake.stdout.emit("close");
    else fake.exit(1, null);
    await expect(pending).rejects.toMatchObject({ code: "json_rpc_write_ambiguous" });
  });

  it("classifies pre-write validation and synchronous write rejection as deterministic", async () => {
    // Break caught: an invalid response being unnecessarily terminalized as an unknown authorization outcome.
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    await expect(client.respondAsync(null as never, { decision: "accept" }, 100)).rejects.toBeInstanceOf(JsonRpcWriteDeterministicError);
    fake.stdin.write = () => { throw new Error("not writable"); };
    await expect(client.respondAsync("approval-sync", { decision: "accept" }, 100)).rejects.toBeInstanceOf(JsonRpcWriteDeterministicError);
  });

  it("waits for a real Writable callback and treats its asynchronous EPIPE as ambiguous", async () => {
    // Break caught: Node Writable backpressure/callback failure being treated differently from the production child stdin stream.
    const fake = new FakeJsonlProcess();
    const stdin = new Writable({
      write(_chunk, _encoding, callback) {
        queueMicrotask(() => callback(Object.assign(new Error("EPIPE"), { code: "EPIPE" })));
      },
    });
    stdin.on("error", () => {});
    Object.assign(fake, { stdin });
    const client = new JsonRpcClient(fake);
    await expect(client.respondAsync("approval-writable", { decision: "accept" }, 100)).rejects.toBeInstanceOf(JsonRpcWriteAmbiguousError);
  });

  it("correlates out-of-order responses by request ID", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);

    const first = client.request<{ thread: { id: string } }>("thread/read", {
      threadId: "thr-1",
      includeTurns: false,
    });
    const second = client.request<{ thread: { id: string } }>("thread/read", {
      threadId: "thr-2",
      includeTurns: false,
    });

    expect(fake.sentMessages()).toEqual([
      { id: 1, method: "thread/read", params: { threadId: "thr-1", includeTurns: false } },
      { id: 2, method: "thread/read", params: { threadId: "thr-2", includeTurns: false } },
    ]);

    fake.emitLine({ id: 2, result: { thread: { id: "thr-2" } } });
    fake.emitLine({ id: 1, result: { thread: { id: "thr-1" } } });

    await expect(first).resolves.toEqual({ thread: { id: "thr-1" } });
    await expect(second).resolves.toEqual({ thread: { id: "thr-2" } });
  });

  it("parses responses split across chunks and multiple lines per chunk", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const first = client.request<number>("one", {});
    const second = client.request<number>("two", {});

    fake.emitRaw('{"id":1,"res');
    fake.emitRaw('ult":11}\n{"id":2,"result":22}\n');

    await expect(first).resolves.toBe(11);
    await expect(second).resolves.toBe(22);
  });

  it("surfaces JSON-RPC errors with their code and data", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request("thread/read", { threadId: "missing", includeTurns: false });

    fake.emitLine({
      id: 1,
      error: { code: -32601, message: "Method not found", data: { method: "thread/read" } },
    });

    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(JsonRpcError);
    expect(error).toMatchObject({
      code: -32601,
      message: "Method not found",
      data: { method: "thread/read" },
    });
  });

  it.each([
    ["missing", { result: { ok: true } }],
    ["invalid", { id: null, result: { ok: true } }],
  ] as const)("terminalizes when a response has a %s request ID", async (_label, response) => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request("thread/list", {});

    fake.emitLine(response);
    fake.exit(29, null);

    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(JsonRpcProtocolError);
    expect(error).toMatchObject({ message: "Codex App Server response has an invalid or missing id" });
    await expect(client.request("thread/read", {})).rejects.toBe(error);
  });

  it.each([
    ["missing outcome", { id: 1 }],
    [
      "both result and error",
      { id: 1, result: null, error: { code: -32603, message: "Internal error" } },
    ],
    ["malformed error", { id: 1, error: { code: "-32603", message: 7 } }],
  ] as const)("rejects a response with %s", async (_label, response) => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request("initialize", {});

    fake.emitLine(response);

    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(JsonRpcProtocolError);
    expect(error).toMatchObject({ message: "Codex App Server response must contain exactly one valid result or error" });
    await expect(client.request("thread/list", {})).rejects.toBe(error);
  });

  it("rejects every pending and future request after the process exits", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const first = client.request("one", {});
    const second = client.request("two", {});

    fake.exit(17, null);

    await expect(first).rejects.toThrow("exited with code 17");
    await expect(second).rejects.toThrow("exited with code 17");
    await expect(client.request("three", {})).rejects.toThrow("exited with code 17");
  });

  it("rejects a partial final JSONL line as a protocol error on stdout EOF", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request("thread/read", { threadId: "thr-1", includeTurns: false });

    fake.emitRaw('{"id":1,"result":');
    fake.stdout.emit("end");
    fake.exit(0, null);

    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(JsonRpcProtocolError);
    expect(error).toMatchObject({ message: "Codex App Server stdout ended with an incomplete JSONL line" });
    await expect(client.request("thread/list", {})).rejects.toBe(error);
  });

  it.each([
    ["end", "ended"],
    ["close", "closed"],
  ] as const)("terminalizes on stdout %s before process exit", async (event, word) => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request("thread/list", {});

    fake.stdout.emit(event);
    fake.exit(19, null);

    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toMatchObject({ message: `Codex App Server stdout ${word}` });
    await expect(client.request("thread/read", {})).rejects.toBe(error);
  });

  it("terminalizes on stdout error and preserves the first terminal cause", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request("thread/list", {});
    const streamError = new Error("stdout read failed");

    fake.stdout.emit("error", streamError);
    fake.exit(23, null);

    await expect(pending).rejects.toBe(streamError);
    await expect(client.request("thread/read", {})).rejects.toBe(streamError);
  });

  it("accepts valid App Server responses larger than the former 8 MiB limit", async () => {
    // Break caught: a mapped task with a long history can produce a valid
    // thread/read response above 8 MiB, and terminalizing the shared App
    // Server connection disables both directions of synchronization.
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request<{ payload: string }>("thread/read", { threadId: "thr-large", includeTurns: true });
    const payload = "x".repeat(9 * 1024 * 1024);

    fake.emitLine({ id: 1, result: { payload } });

    await expect(pending.then((result) => result.payload.length)).resolves.toBe(9 * 1024 * 1024);
  });

  it("isolates an oversized response without terminalizing the shared connection", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const oversized = client.request("thread/read", { threadId: "thr-large", includeTurns: true });
    const next = client.request<{ ok: boolean }>("thread/list", {});
    const payload = "x".repeat(JSONL_MAX_LINE_BYTES + 1);

    fake.emitLine({ id: 1, result: { payload } });
    fake.emitLine({ id: 2, result: { ok: true } });

    await expect(oversized).rejects.toMatchObject({ maxLineBytes: JSONL_MAX_LINE_BYTES });
    await expect(next).resolves.toEqual({ ok: true });
  });

  it("writes notifications and server-request responses as newline-delimited protocol messages", () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);

    client.notify("initialized");
    client.respond("approval-1", { decision: "accept" });

    expect(fake.sentMessages()).toEqual([
      { method: "initialized" },
      { id: "approval-1", result: { decision: "accept" } },
    ]);
    expect(fake.writes.every((write) => write.endsWith("\n"))).toBe(true);
  });

  it("delivers inbound notifications and server requests without treating requests as responses", () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const calls: unknown[] = [];
    client.onNotification((notification) => calls.push(notification));

    fake.emitLine({ method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-1" } } });
    fake.emitLine({
      id: "approval-1",
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thr-1",
        turnId: "turn-1",
        itemId: "item-1",
        startedAtMs: 1_700_000_000_000,
        reason: null,
        grantRoot: null,
      },
    });

    expect(calls).toEqual([
      { method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-1" } } },
      {
        id: "approval-1",
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thr-1",
          turnId: "turn-1",
          itemId: "item-1",
          startedAtMs: 1_700_000_000_000,
          reason: null,
          grantRoot: null,
        },
      },
    ]);
  });
});
