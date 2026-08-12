import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { SyncStore } from "../src/store/store.js";

const openStores: SyncStore[] = [];
const temporaryDirectories: string[] = [];

function openStore(path = ":memory:"): SyncStore {
  const store = SyncStore.open(path);
  openStores.push(store);
  return store;
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    store.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("SyncStore", () => {
  it("claims an inbound event or message only once", () => {
    // Break caught: retrying either a repeated Feishu event or the same message under a new event ID.
    const store = openStore();

    expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-1" })).toBe(true);
    expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-1" })).toBe(false);
    expect(store.claimInboundMessage({ eventId: "evt-2", messageId: "msg-1" })).toBe(false);
    expect(store.claimInboundMessage({ eventId: "evt-1", messageId: "msg-2" })).toBe(false);
  });

  it("enforces one active chat per thread and one active thread per chat", () => {
    // Break caught: allowing either side of an active thread/chat mapping to fan out.
    const store = openStore();

    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });

    expect(() =>
      store.bindThreadChat({ threadId: "thr-1", chatId: "oc-2", projectKey: "p-1" }),
    ).toThrow(/unique/i);
    expect(() =>
      store.bindThreadChat({ threadId: "thr-2", chatId: "oc-1", projectKey: "p-1" }),
    ).toThrow(/unique/i);
  });

  it("reactivates the same frozen thread and chat pair", () => {
    // Break caught: inserting a frozen exact pair again and colliding with the ordinary pair constraint.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-rebind-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    first.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });
    first.close();
    openStores.splice(openStores.indexOf(first), 1);

    const raw = new Database(path);
    raw.prepare("UPDATE chats SET state = 'frozen' WHERE thread_id = ? AND chat_id = ?").run("thr-1", "oc-1");
    raw.close();

    const reopened = openStore(path);
    expect(() =>
      reopened.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" }),
    ).not.toThrow();

    expect(() =>
      reopened.bindThreadChat({ threadId: "thr-1", chatId: "oc-2", projectKey: "p-1" }),
    ).toThrow(/unique/i);
  });

  it("records one outbound intent per idempotency key and completes that intent", () => {
    // Break caught: duplicate external sends or completing a different persisted intent.
    const store = openStore();
    const input = {
      idempotencyKey: "send-1",
      kind: "send-message",
      payload: { chatId: "oc-1", text: "hello" },
      createdAt: 100,
    };

    expect(store.recordOutboundIntent(input)).toEqual({
      ...input,
      state: "pending",
      result: null,
      completedAt: null,
    });
    expect(store.recordOutboundIntent({ ...input, payload: { ignored: true }, createdAt: 200 })).toEqual({
      ...input,
      state: "pending",
      result: null,
      completedAt: null,
    });
    expect(store.completeOutboundIntent("send-1", { messageId: "om-1" }, 300)).toEqual({
      ...input,
      state: "completed",
      result: { messageId: "om-1" },
      completedAt: 300,
    });
  });

  it("recovers a pending outbound intent after closing and reopening the database", () => {
    // Break caught: keeping pending intents only in process memory or losing them on database close.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-store-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = openStore(path);
    const input = {
      idempotencyKey: "recover-1",
      kind: "patch-card",
      payload: { cardId: "card-1", version: 2 },
      createdAt: 400,
    };

    first.recordOutboundIntent(input);
    first.close();
    openStores.splice(openStores.indexOf(first), 1);

    const reopened = openStore(path);
    expect(reopened.recordOutboundIntent({ ...input, payload: { ignored: true } })).toEqual({
      ...input,
      state: "pending",
      result: null,
      completedAt: null,
    });
  });

  it("upserts project policy and appends audit events", () => {
    // Break caught: stale project access modes or audit writes that are not persisted through the store API.
    const store = openStore();

    expect(store.saveProjectPolicy({ projectKey: "p-1", accessMode: "read-only", updatedAt: 10 })).toEqual({
      projectKey: "p-1",
      accessMode: "read-only",
      updatedAt: 10,
    });
    expect(store.saveProjectPolicy({ projectKey: "p-1", accessMode: "workspace-write", updatedAt: 20 })).toEqual({
      projectKey: "p-1",
      accessMode: "workspace-write",
      updatedAt: 20,
    });
    expect(
      store.appendAuditEvent({
        kind: "policy-updated",
        projectKey: "p-1",
        details: { accessMode: "workspace-write" },
        createdAt: 20,
      }),
    ).toMatchObject({
      kind: "policy-updated",
      projectKey: "p-1",
      details: { accessMode: "workspace-write" },
      createdAt: 20,
    });
  });
});
