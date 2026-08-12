import { describe, expect, it } from "vitest";

import {
  JSONL_MAX_LINE_BYTES,
  JsonRpcClient,
  JsonRpcError,
  JsonRpcProtocolError,
} from "../src/json-rpc-client.js";
import { FakeJsonlProcess } from "./fake-jsonl-process.js";

describe("JsonRpcClient", () => {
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

  it("rejects pending work when a JSONL input line exceeds 8 MiB", async () => {
    const fake = new FakeJsonlProcess();
    const client = new JsonRpcClient(fake);
    const pending = client.request("thread/read", { threadId: "thr-1", includeTurns: false });

    fake.emitRaw(Buffer.alloc(JSONL_MAX_LINE_BYTES + 1, 0x20));

    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(JsonRpcProtocolError);
    expect(error).toMatchObject({ maxLineBytes: 8 * 1024 * 1024 });
    await expect(client.request("thread/list", {})).rejects.toBe(error);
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
