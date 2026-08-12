import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SyncStore } from "../src/store/store.js";

const stores: SyncStore[] = [];
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("safe-point input queue", () => {
  it("claims pending input by creation time and deterministic message-ID tie break", () => {
    // Break caught: delivering later input first or relying on SQLite's unspecified tie ordering.
    const store = SyncStore.open(":memory:");
    stores.push(store);
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });

    store.enqueueInput({ threadId: "thr-1", messageId: "m2", createdAt: 20, text: "second", attachments: [] });
    store.enqueueInput({ threadId: "thr-1", messageId: "m-b", createdAt: 10, text: "tie second", attachments: [] });
    store.enqueueInput({ threadId: "thr-1", messageId: "m-a", createdAt: 10, text: "first", attachments: [] });

    expect(store.claimNextInput("thr-1")?.messageId).toBe("m-a");
    expect(store.claimNextInput("thr-1")?.messageId).toBe("m-b");
    expect(store.claimNextInput("thr-1")?.messageId).toBe("m2");
    expect(store.claimNextInput("thr-1")).toBeNull();
  });

  it("atomically prevents two database connections from claiming the same input", () => {
    // Break caught: selecting without transitioning state in the same transaction, allowing duplicate turns.
    const directory = mkdtempSync(join(tmpdir(), "codex-feishu-queue-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "sync.sqlite");
    const first = SyncStore.open(path);
    const second = SyncStore.open(path);
    stores.push(first, second);
    first.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "p-1" });
    first.enqueueInput({
      threadId: "thr-1",
      messageId: "m1",
      createdAt: 10,
      text: "only once",
      attachments: [{ fileKey: "f1", name: "a.txt", mimeType: "text/plain", sizeBytes: 4 }],
    });

    expect(first.claimNextInput("thr-1")).toMatchObject({ messageId: "m1", text: "only once" });
    expect(second.claimNextInput("thr-1")).toBeNull();
  });
});
