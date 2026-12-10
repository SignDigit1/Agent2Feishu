import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServer } from "@codex-feishu/codex/app-server";
import { JsonRpcWriteDeterministicError } from "@codex-feishu/codex/json-rpc-client";
import { FakeJsonlProcess } from "../../../packages/codex/test/fake-jsonl-process.js";
import { CodexDesktopQueueDelivery } from "../src/codex-desktop-queue.js";

const servers: CodexAppServer[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(); });

const input = {
  threadId: "thr-original", text: "引用的飞书消息：\n> 原文\n\n当前输入：\n继续", cwd: "/repo",
  clientUserMessageId: "feishu:om-1", approvalPolicy: "on-request" as const,
  sandboxPolicy: { type: "dangerFullAccess" as const },
};

describe("CodexDesktopQueueDelivery", () => {
  it("queues on the existing thread before waking its desktop writer, without resume or turn/start", async () => {
    const fake = new FakeJsonlProcess();
    const starting = CodexAppServer.start({ spawnProcess: () => fake, experimentalApi: true });
    expect(fake.sentMessages()[0]).toMatchObject({ params: { capabilities: { experimentalApi: true } } });
    fake.emitLine({ id: 1, result: {} });
    const codex = await starting;
    servers.push(codex);
    const order: string[] = [];
    const wakeThread = vi.fn(async () => { order.push("wake"); });
    const onQueued = vi.fn(async () => { order.push("queued-card"); });
    const delivery = new CodexDesktopQueueDelivery({ codex, wakeThread, onQueued });
    const sending = delivery.send(input);
    const queued = fake.sentMessages().at(-1);
    expect(queued).toMatchObject({ method: "thread/queue/add", params: {
      threadId: input.threadId, clientUserMessageId: input.clientUserMessageId,
      input: [{ type: "text", text: input.text, text_elements: [] }],
    } });
    expect(wakeThread).not.toHaveBeenCalled();
    fake.emitLine({ id: queued?.id, result: { queuedSubmission: { id: "q-1", clientUserMessageId: input.clientUserMessageId } } });
    await expect(sending).resolves.toEqual({ status: "accepted" });
    expect(wakeThread).toHaveBeenCalledExactlyOnceWith(input.threadId);
    expect(onQueued).toHaveBeenCalledExactlyOnceWith(input);
    expect(order).toEqual(["queued-card", "wake"]);
    expect(fake.sentMessages().map(message => message.method)).toEqual(["initialize", "initialized", "thread/queue/add"]);
  });

  it("does not enqueue again or fall back to another writer when the OS wake fails", async () => {
    const addToThreadQueue = vi.fn(async () => ({ queuedSubmission: { id: "q-1", clientUserMessageId: input.clientUserMessageId } }));
    const warn = vi.fn();
    const delivery = new CodexDesktopQueueDelivery({ codex: { addToThreadQueue } as never, warn,
      wakeThread: async () => { throw new Error("open failed"); },
    });
    await expect(delivery.send(input)).resolves.toEqual({ status: "accepted" });
    expect(addToThreadQueue).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledExactlyOnceWith("Codex input is queued, but the desktop wake request failed");
  });

  it("leaves a lost queue response ambiguous and never wakes or replays it", async () => {
    const addToThreadQueue = vi.fn(async () => { throw new Error("response lost"); });
    const wakeThread = vi.fn();
    const delivery = new CodexDesktopQueueDelivery({ codex: { addToThreadQueue }, wakeThread });
    await expect(delivery.send(input)).resolves.toEqual({ status: "ambiguous" });
    expect(addToThreadQueue).toHaveBeenCalledOnce();
    expect(wakeThread).not.toHaveBeenCalled();
  });

  it("only permits a retry when the queue request was definitely not written", async () => {
    const delivery = new CodexDesktopQueueDelivery({ codex: { addToThreadQueue: async () => {
      throw new JsonRpcWriteDeterministicError("serialization failed");
    } } });
    await expect(delivery.send(input)).resolves.toEqual({ status: "retryable" });
  });

  it.each([{}, { queuedSubmission: { id: "q-1", clientUserMessageId: "different" } }])("rejects an unverified queue acknowledgement", async response => {
    const wakeThread = vi.fn();
    const delivery = new CodexDesktopQueueDelivery({ codex: { addToThreadQueue: async () => response } as never, wakeThread });
    await expect(delivery.send(input)).resolves.toEqual({ status: "ambiguous" });
    expect(wakeThread).not.toHaveBeenCalled();
  });
});
