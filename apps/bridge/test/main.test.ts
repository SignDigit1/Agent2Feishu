import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startProductionBridge } from "../src/main.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("startProductionBridge", () => {
  it("composes runtime paths, SQLite, App Server compatibility, groups, SDK sender, and IPC without network", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-"));
    directories.push(root);
    const appServer = { stop: vi.fn() };
    const createClient = vi.fn(() => ({ im: {}, cardkit: {} }));
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: {
        applicationSupportDirectory: root,
        databasePath: path.join(root, "sync.sqlite"),
        runDirectory: path.join(root, "run"),
      },
      startAppServer: async () => appServer as never,
      probeCompatibility: async () => ({ mode: "outbound-only" }),
      createClient: createClient as never,
    });

    await bridge.close();
    expect(createClient).toHaveBeenCalledWith({ appId: "app-id", appSecret: "app-secret" });
    expect(appServer.stop).toHaveBeenCalledOnce();
  });
});
