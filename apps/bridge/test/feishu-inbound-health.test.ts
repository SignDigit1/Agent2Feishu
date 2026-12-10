import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FEISHU_INBOUND_HEALTH_FILE,
  FeishuInboundHealthMonitor,
  isFeishuInboundHealthy,
  readFeishuInboundHealth,
} from "../src/feishu-inbound-health.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("FeishuInboundHealthMonitor", () => {
  it("persists content-free liveness and removes it on close", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-inbound-health-"));
    directories.push(root);
    let now = 1_000;
    const monitor = new FeishuInboundHealthMonitor({ runDirectory: root, now: () => now });
    await monitor.start();
    monitor.recordWebSocket("connected");
    now = 2_000;
    monitor.recordHistory({ checkedAt: now, activeChatCount: 2, successfulChatCount: 2, failedChatCount: 0 });
    await monitor.flush();

    const snapshot = await readFeishuInboundHealth(root);
    expect(snapshot).toMatchObject({ websocketState: "connected", activeChatCount: 2, lastHistorySuccessAt: 2_000 });
    expect(isFeishuInboundHealthy(snapshot!, 2_100)).toBe(true);
    expect(isFeishuInboundHealthy(snapshot!, 100_000)).toBe(false);

    await monitor.close();
    await expect(readFile(path.join(root, FEISHU_INBOUND_HEALTH_FILE), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
