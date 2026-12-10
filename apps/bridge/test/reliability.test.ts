import { lstat, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SyncStore } from "@codex-feishu/core/store";
import { describe, expect, it, vi } from "vitest";

import { KEYCHAIN_SERVICES, type CredentialStore } from "../src/credentials.js";

import {
  maintainDailyBackups,
  recoverInterruptedOperation,
  renderDoctorReport,
} from "../src/diagnostics.js";
import { resolveInstalledCodexCommand, startInstalledBridge, startProductionBridge } from "../src/main.js";

describe("bridge reliability", () => {
  it("finds Codex in the current ChatGPT app bundle before the legacy location", () => {
    const current = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    const visited: string[] = [];

    expect(resolveInstalledCodexCommand(undefined, (candidate) => {
      visited.push(candidate);
      return candidate === current;
    })).toBe(current);
    expect(visited).toEqual([current]);
  });

  it("renders only whitelisted doctor fields and hashes every identifier", () => {
    // Break caught: leaking credentials, absolute paths, prompts, replies, or raw IDs in diagnostics.
    const output = renderDoctorReport({
      versions: { bridge: "0.1.0", codex: "0.147.0-alpha.6.5", sdk: "1.73.0" },
      capabilities: { desktopThreadRead: true, feishuWebSocket: true, cardKit: false },
      connection: { bridge: "running", feishu: "connected", codex: "available" },
      queueCounts: { inbound: 2, outbound: 1, approvals: 0 },
      identifiers: { projects: ["voice-project"], chats: ["oc-secret-chat"], threads: ["thread-private"] },
      sensitiveContext: {
        appSecret: "secret-value",
        cwd: "/Users/alice/private-repo",
        prompt: "fix the private customer issue",
        reply: "full answer contents",
        token: "tenant-access-token",
      },
    });

    expect(output).toContain('"bridge": "0.1.0"');
    expect(output).toContain('"desktopThreadRead": true');
    expect(output).toContain('"inbound": 2');
    expect(output).toMatch(/"projects": \[\n\s+"sha256:[a-f0-9]{16}"/u);
    expect(output).not.toMatch(/secret-value|\/Users\/alice|private customer|full answer|tenant-access-token|voice-project|oc-secret-chat|thread-private/u);
  });

  it("marks a running operation without a terminal event as needs_confirmation", () => {
    // Break caught: automatically replaying an externally ambiguous turn after a crash.
    expect(recoverInterruptedOperation({ state: "running", terminalEvent: null })).toBe("needs_confirmation");
    expect(recoverInterruptedOperation({ state: "running", terminalEvent: "completed" })).toBe("completed");
    expect(recoverInterruptedOperation({ state: "pending", terminalEvent: null })).toBe("pending");
  });

  it("checkpoints SQLite and retains exactly seven daily online backups", async () => {
    // Break caught: copying a live WAL database unsafely or retaining unbounded backup history.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-backups-"));
    const databasePath = path.join(root, "sync.sqlite");
    const backupDirectory = path.join(root, "backups");
    const store = SyncStore.open(databasePath);
    store.bindThreadChat({ threadId: "thread-private", chatId: "oc-secret-chat", projectKey: "voice-project", cwd: "/Users/alice/private-repo" });
    try {
      for (let day = 1; day <= 8; day += 1) {
        await maintainDailyBackups({
          store,
          backupDirectory,
          now: new Date(Date.UTC(2026, 7, day, 12)),
        });
      }
      const backups = (await readdir(backupDirectory)).sort();
      expect(backups).toEqual([
        "2026-08-02.sqlite",
        "2026-08-03.sqlite",
        "2026-08-04.sqlite",
        "2026-08-05.sqlite",
        "2026-08-06.sqlite",
        "2026-08-07.sqlite",
        "2026-08-08.sqlite",
      ]);
      expect((await lstat(backupDirectory)).mode & 0o777).toBe(0o700);
      expect((await lstat(path.join(backupDirectory, backups.at(-1)!))).mode & 0o777).toBe(0o600);
      const restored = SyncStore.open(path.join(backupDirectory, backups.at(-1)!));
      expect(restored.findThreadChatMapping("thread-private")).toMatchObject({ chatId: "oc-secret-chat", state: "active" });
      restored.close();
    } finally {
      store.close();
    }
  });

  it("starts database maintenance before accepting the production channel", async () => {
    // Break caught: backup support existing only as an unused utility while the daemon never invokes it.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-production-backup-"));
    const connectedAfterBackup: boolean[] = [];
    const bridge = await startProductionBridge({
      installationNonce: "0123456789abcdef0123456789abcdef",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "app-id", appSecret: "app-secret" },
      paths: { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: path.join(root, "run") },
      startAppServer: async () => ({ stop() {}, onNotification: () => () => undefined }) as never,
      probeCompatibility: async () => ({ mode: "outbound-only" }),
      createClient: (() => ({ im: {}, cardkit: {} })) as never,
      createChannel: (() => ({
        connect: async () => { connectedAfterBackup.push((await readdir(path.join(root, "backups"))).some((name) => name.endsWith(".sqlite"))); },
        close: async () => undefined,
      })) as never,
      startBridge: (async (input: { onClose?(): Promise<void> | void }) => ({ orchestrator: {}, close: async () => { await input.onClose?.(); } })) as never,
    });
    try {
      expect(connectedAfterBackup).toEqual([true]);
    } finally {
      await bridge.close();
    }
  });

  it("starts the installed daemon from Keychain credentials and non-secret bot config", async () => {
    // Break caught: the installed bridge bundle exporting functions and exiting without starting the service.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-installed-"));
    const paths = { applicationSupportDirectory: root, databasePath: path.join(root, "sync.sqlite"), runDirectory: path.join(root, "run") };
    await writeFile(path.join(root, "config.json"), JSON.stringify({ botOpenId: "ou-bot" }), "utf8");
    await writeFile(path.join(root, "preferences.json"), JSON.stringify({ notificationMode: "always" }), "utf8");
    const values = new Map<string, Uint8Array>([
      [KEYCHAIN_SERVICES.appId, Buffer.from("cli-app")],
      [KEYCHAIN_SERVICES.appSecret, Buffer.from("secret")],
      [KEYCHAIN_SERVICES.ownerOpenId, Buffer.from("ou-owner")],
      [KEYCHAIN_SERVICES.installNonce, Buffer.from("nonce")],
    ]);
    const credentialStore: CredentialStore = {
      get: async (service) => values.get(service) ?? null,
      set: async () => undefined,
      delete: async () => undefined,
    };
    const running = { orchestrator: {}, close: vi.fn(async () => undefined) } as never;
    const start = vi.fn(async () => running);

    await expect(startInstalledBridge({ paths, credentialStore, startProductionBridge: start })).resolves.toBe(running);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      installationNonce: "nonce",
      ownerOpenId: "ou-owner",
      botOpenId: "ou-bot",
      credentials: { appId: "cli-app", appSecret: "secret" },
      notificationMode: "always",
      userAuth: expect.objectContaining({ muteChat: expect.any(Function) }),
      paths,
    }));
  });

});
