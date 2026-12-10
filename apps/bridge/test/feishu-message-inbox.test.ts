import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncStore } from "@codex-feishu/core/store";
import { FeishuMessageInbox } from "../src/feishu-message-inbox.js";

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const message = { eventId: "evt-1", messageId: "om-1", chatId: "oc-1", senderOpenId: "ou-owner", text: "继续", mentionedBot: false, createdAt: 100, attachments: [], parentMessageId: "om-parent" };
async function openStore() {
  const root = await mkdtemp(path.join(tmpdir(), "feishu-inbox-"));
  directories.push(root);
  return { root, store: SyncStore.open(path.join(root, "sync.sqlite")) };
}

describe("FeishuMessageInbox", () => {
  it("commits a receipt before acknowledging and drains the asynchronous delivery on close", async () => {
    const { root, store } = await openStore();
    let release!: () => void;
    const deliver = vi.fn(async () => new Promise<void>(resolve => { release = resolve; }));
    const inbox = new FeishuMessageInbox({ store, deliver, warn: vi.fn() });
    expect(inbox.accept(message)).toBeUndefined();
    const peer = SyncStore.open(path.join(root, "sync.sqlite"));
    expect(peer.findOutboundIntent("feishu-receipt:om-1")).toMatchObject({ state: "pending", payload: message });
    peer.close();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    inbox.accept({ ...message, eventId: "poll:om-1" });
    let closed = false;
    const closing = inbox.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    await closing;
    expect(deliver).toHaveBeenCalledOnce();
    expect(store.findOutboundIntent("feishu-receipt:om-1")?.state).toBe("completed");
    store.close();
  });

  it("recovers an acknowledged receipt after restart without replaying completed receipts", async () => {
    const { root, store } = await openStore();
    store.recordOutboundIntent({ idempotencyKey: "feishu-receipt:om-1", kind: "feishu-message-receipt", payload: message });
    store.close();
    const reopened = SyncStore.open(path.join(root, "sync.sqlite"));
    const deliver = vi.fn(async () => undefined);
    const inbox = new FeishuMessageInbox({ store: reopened, deliver, warn: vi.fn() });
    inbox.start();
    await vi.waitFor(() => expect(reopened.findOutboundIntent("feishu-receipt:om-1")?.state).toBe("completed"));
    inbox.accept(message);
    await inbox.close();
    expect(deliver).toHaveBeenCalledExactlyOnceWith(message);
    reopened.close();
  });

  it("keeps a failed receipt pending and retries via the existing downstream dedup path", async () => {
    const { store } = await openStore();
    vi.useFakeTimers();
    const deliver = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue(undefined);
    const warn = vi.fn();
    const inbox = new FeishuMessageInbox({ store, deliver, warn });
    inbox.start();
    inbox.accept(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.findOutboundIntent("feishu-receipt:om-1")?.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.findOutboundIntent("feishu-receipt:om-1")?.state).toBe("completed");
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    await inbox.close();
    store.close();
  });

  it("preserves same-chat order while allowing another chat to proceed", async () => {
    const { store } = await openStore();
    let release!: () => void;
    const order: string[] = [];
    const deliver = async (input: typeof message) => {
      order.push(input.messageId);
      if (input.messageId === "om-1") await new Promise<void>(resolve => { release = resolve; });
    };
    const inbox = new FeishuMessageInbox({ store, deliver, warn: vi.fn() });
    inbox.accept(message);
    inbox.accept({ ...message, messageId: "om-2" });
    inbox.accept({ ...message, messageId: "om-3", chatId: "oc-other" });
    await vi.waitFor(() => expect(order).toEqual(["om-1", "om-3"]));
    release();
    await inbox.close();
    expect(order).toEqual(["om-1", "om-3", "om-2"]);
    store.close();
  });
});
