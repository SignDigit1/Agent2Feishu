import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { KEYCHAIN_SERVICES, type CredentialStore } from "@codex-feishu/bridge/credentials";
import { SyncStore } from "@codex-feishu/core/store";
import {
  CONTROL_COMMANDS,
  SetupController,
  dispatchControlCommand,
  readInstalledBridgeStatus,
  readInstalledSetupStatus,
  runInstalledProject,
  runInstalledSetup,
  runInstalledSetupCheckJson,
  runInstalledSetupJson,
  type ControlRuntime,
  type RobotSetupGateway,
  type SetupInspection,
} from "../src/main.js";

const completeInspection: SetupInspection = {
  available: true,
  currentScopes: [
    "application:application:self_manage",
    "im:chat:create",
    "im:chat",
    "im:chat:readonly",
    "im:chat:operate_as_owner",
    "im:message",
    "im:message:send_as_bot",
    "im:resource",
    "cardkit:card:write",
    "contact:user.id:readonly",
  ],
  onlineVersionId: "oav-live",
  onlineVersion: "1.0.0",
  onlineScopes: [
    "application:application:self_manage",
    "im:chat:create",
    "im:chat",
    "im:chat:readonly",
    "im:chat:operate_as_owner",
    "im:message",
    "im:message:send_as_bot",
    "im:resource",
    "cardkit:card:write",
    "contact:user.id:readonly",
  ],
  onlineEvents: ["im.message.receive_v1", "im.chat.member.bot.deleted_v1"],
  callbackType: "websocket",
  callbacks: ["card.action.trigger"],
};

function localPaths(root: string) {
  return {
    applicationSupportDirectory: root,
    databasePath: path.join(root, "sync.sqlite"),
    runDirectory: path.join(root, "run"),
  };
}

class MemoryKeychain implements CredentialStore {
  readonly values = new Map<string, Uint8Array>();
  readonly operations: string[] = [];
  readonly failures = new Map<string, Set<number>>();
  readonly attempts = new Map<string, number>();

  constructor(private readonly onOperation?: (operation: string) => void) {}

  failOn(operation: string, attempt: number): void {
    const attempts = this.failures.get(operation) ?? new Set<number>();
    attempts.add(attempt);
    this.failures.set(operation, attempts);
  }

  async set(service: string, secret: Uint8Array): Promise<void> {
    const operation = `set:${service}`;
    this.#record(operation);
    this.#throwIfConfigured(operation);
    this.values.set(service, secret.slice());
  }

  async get(service: string): Promise<Uint8Array | null> {
    const value = this.values.get(service);
    return value?.slice() ?? null;
  }

  async delete(service: string): Promise<void> {
    const operation = `delete:${service}`;
    this.#record(operation);
    this.#throwIfConfigured(operation);
    this.values.delete(service);
  }

  #record(operation: string): void {
    this.operations.push(operation);
    this.onOperation?.(operation);
  }

  #throwIfConfigured(operation: string): void {
    const attempt = (this.attempts.get(operation) ?? 0) + 1;
    this.attempts.set(operation, attempt);
    if (this.failures.get(operation)?.has(attempt)) throw new Error("Credential store unavailable");
  }
}

function activeCredentials(): Map<string, Uint8Array> {
  return new Map([
    [KEYCHAIN_SERVICES.appId, Buffer.from("cli-previous")],
    [KEYCHAIN_SERVICES.appSecret, Buffer.from("previous-secret")],
    [KEYCHAIN_SERVICES.ownerOpenId, Buffer.from("ou-previous-owner")],
    [KEYCHAIN_SERVICES.installNonce, Buffer.from("previous-nonce")],
  ]);
}

function installActiveCredentials(keychain: MemoryKeychain, active = activeCredentials()): Map<string, Uint8Array> {
  for (const [service, value] of active) keychain.values.set(service, value);
  return active;
}

function expectActiveCredentials(keychain: MemoryKeychain, active: Map<string, Uint8Array>): void {
  for (const [service, expected] of active) expect(keychain.values.get(service)).toEqual(expected);
}

function setupTransactionOptions() {
  return {
    readConfig: async () => null,
    restoreConfig: async () => undefined,
    restart: async () => undefined,
  };
}

function robot(overrides: Partial<RobotSetupGateway> = {}): RobotSetupGateway {
  return {
    validateCredentials: vi.fn(async () => ({ botOpenId: "ou-new-bot" })),
    lookupOwnerByMobile: vi.fn(async () => ({ ownerOpenId: "ou-resolved-owner" })),
    confirmOwner: vi.fn(async () => true),
    pauseIngress: vi.fn(async () => undefined),
    resumeIngress: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => undefined),
    mappedChatIds: vi.fn(async () => ["oc-movable", "oc-manual"]),
    addBotToChat: vi.fn(async (chatId) => chatId === "oc-movable"),
    markAwaitingManualBot: vi.fn(async () => undefined),
    confirmReplacement: vi.fn(async () => true),
    ...overrides,
  };
}

describe("secure setup and robot replacement", () => {
  it("validates credentials before phone entry and returns app-specific configuration links", async () => {
    const requestBotInfo = vi.fn(async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } }));
    const inspectApplication = vi.fn(async () => completeInspection);

    const result = await runInstalledSetupCheckJson(JSON.stringify({ appId: "cli_app", appSecret: "secret-value" }), { requestBotInfo, inspectApplication });

    expect(requestBotInfo).toHaveBeenCalledWith({ appId: "cli_app", appSecret: "secret-value" });
    expect(inspectApplication).toHaveBeenCalledWith({ appId: "cli_app", appSecret: "secret-value" });
    expect(result.validated).toBe(true);
    expect(result.checks[0]).toMatchObject({ id: "credentials", status: "passed" });
    expect(result.checks.find((item) => item.id === "permissions")).toMatchObject({ status: "passed" });
    expect(result.checks.find((item) => item.id === "events")).toMatchObject({ status: "passed" });
    expect(result.checks.find((item) => item.id === "events")?.detail).toContain("核心事件：\n  ✓ 接收消息");
    expect(result.checks.find((item) => item.id === "events")?.detail).toContain("可选事件：\n  ✓ 机器人被移出群");
    expect(result.checks.map((item) => item.id)).toEqual(["credentials", "permissions", "events"]);
    expect(result.checks.map((item) => item.id)).not.toContain("publish");
    expect(result.checks.find((item) => item.id === "permissions")?.actionUrl).toContain("https://open.feishu.cn/app/cli_app/auth?");
    expect(result.checks.find((item) => item.id === "permissions")?.actionUrl).toContain("contact%3Auser.id%3Areadonly");
    expect(result.checks.find((item) => item.id === "events")?.actionUrl).toBe("https://open.feishu.cn/app/cli_app/event");
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });

  it("lists the exact missing permissions without a separate version check", async () => {
    const result = await runInstalledSetupCheckJson(JSON.stringify({ appId: "cli_app", appSecret: "secret-value" }), {
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } }),
      inspectApplication: async () => ({
        ...completeInspection,
        currentScopes: completeInspection.currentScopes.filter((scope) => scope !== "cardkit:card:write"),
        onlineScopes: completeInspection.onlineScopes.filter((scope) => scope !== "cardkit:card:write"),
        onlineEvents: ["im.message.receive_v1"],
      }),
    });

    expect(result.checks.find((item) => item.id === "permissions")).toMatchObject({
      status: "missing",
      detail: expect.stringContaining("创建与更新卡片（cardkit:card:write）"),
    });
    expect(result.checks.find((item) => item.id === "events")).toMatchObject({
      status: "warning",
      detail: expect.stringContaining("机器人被移出群（im.chat.member.bot.deleted_v1）"),
    });
    expect(result.checks.map((item) => item.id)).not.toContain("publish");
    expect(result.checks.find((item) => item.id === "credentials")?.status).toBe("passed");
  });

  it("treats the bot-removed event as an optional warning", async () => {
    const result = await runInstalledSetupCheckJson(JSON.stringify({ appId: "cli_app", appSecret: "secret-value" }), {
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } }),
      inspectApplication: async () => ({
        ...completeInspection,
        onlineEvents: ["im.message.receive_v1"],
      }),
    });

    expect(result.checks.find((item) => item.id === "events")).toMatchObject({
      status: "warning",
      detail: expect.stringContaining("不影响正常收发"),
    });
    expect(result.checks.find((item) => item.id === "events")?.detail).toContain("可选事件：\n  ! 机器人被移出群");
    expect(result.checks.find((item) => item.id === "permissions")?.status).toBe("passed");
  });

  it("still blocks when a core receive event is missing", async () => {
    const result = await runInstalledSetupCheckJson(JSON.stringify({ appId: "cli_app", appSecret: "secret-value" }), {
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } }),
      inspectApplication: async () => ({
        ...completeInspection,
        onlineEvents: ["im.chat.member.bot.deleted_v1"],
      }),
    });

    expect(result.checks.find((item) => item.id === "events")).toMatchObject({
      status: "missing",
      detail: expect.stringContaining("接收消息（im.message.receive_v1）"),
    });
  });

  it("explains the self-inspection permission when Feishu configuration cannot be read", async () => {
    const result = await runInstalledSetupCheckJson(JSON.stringify({ appId: "cli_app", appSecret: "secret-value" }), {
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } }),
      inspectApplication: async () => ({ ...completeInspection, available: false }),
    });

    expect(result.checks.find((item) => item.id === "permissions")).toMatchObject({
      status: "missing",
      detail: expect.stringContaining("application:application:self_manage"),
    });
  });

  it("rejects malformed setup checks before making a Feishu request", async () => {
    const requestBotInfo = vi.fn();

    await expect(runInstalledSetupCheckJson(JSON.stringify({ appId: "cli_app", appSecret: "", mobile: "13800138000" }), { requestBotInfo }))
      .rejects.toThrow("请输入有效的 App ID 和 App Secret");
    expect(requestBotInfo).not.toHaveBeenCalled();
  });

  it("stages credentials only in Keychain and never writes the secret to config", async () => {
    // Break caught: setup persisting a Feishu App Secret in JSON or process-visible arguments.
    const keychain = new MemoryKeychain();
    const writeConfig = vi.fn(async () => undefined);
    const setup = new SetupController({ keychain, robot: robot(), writeConfig, ...setupTransactionOptions() });

    await setup.stageCredentials({ appId: "cli_new", appSecret: "secret-value" });

    expect(keychain.operations).toEqual([
      `set:${KEYCHAIN_SERVICES.stagedAppId}`,
      `set:${KEYCHAIN_SERVICES.stagedAppSecret}`,
    ]);
    expect(writeConfig).not.toHaveBeenCalled();
    expect(JSON.stringify([...keychain.values.keys()])).not.toContain("secret-value");
  });

  it("uses the owner lookup after validating staged credentials before promoting", async () => {
    // Break caught: initial setup accepting a caller-provided owner Open ID instead of resolving its mobile through Feishu.
    const operations: string[] = [];
    const keychain = new MemoryKeychain((operation) => {
      if (operation === `set:${KEYCHAIN_SERVICES.stagedAppId}`) operations.push("stage");
      if (operation === `set:${KEYCHAIN_SERVICES.appId}`) operations.push("promote");
    });
    const gateway = robot({
      validateCredentials: vi.fn(async () => {
        operations.push("validateCredentials");
        return { botOpenId: "ou-new-bot" };
      }),
      lookupOwnerByMobile: vi.fn(async () => {
        operations.push("lookupOwnerByMobile");
        return { ownerOpenId: "ou-resolved-owner" };
      }),
    });
    const writeConfig = vi.fn(async () => {
      operations.push("writeConfig");
    });
    const setup = new SetupController({ keychain, robot: gateway, writeConfig, createInstallNonce: () => "nonce-redacted", ...setupTransactionOptions() });

    await setup.setup({ appId: "cli_new", appSecret: "secret-value", mobile: "+8613812345678" });

    expect(gateway.validateCredentials).toHaveBeenCalledWith({ appId: "cli_new", appSecret: "secret-value" });
    expect(gateway.lookupOwnerByMobile).toHaveBeenCalledWith({ appId: "cli_new", appSecret: "secret-value", mobile: "+8613812345678" });
    expect(gateway.confirmOwner).not.toHaveBeenCalled();
    expect(Buffer.from(keychain.values.get(KEYCHAIN_SERVICES.appSecret)!)).toEqual(Buffer.from("secret-value"));
    expect(Buffer.from(keychain.values.get(KEYCHAIN_SERVICES.ownerOpenId)!)).toEqual(Buffer.from("ou-resolved-owner"));
    expect(Buffer.from(keychain.values.get(KEYCHAIN_SERVICES.installNonce)!)).toEqual(Buffer.from("nonce-redacted"));
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppSecret)).toBe(false);
    expect(JSON.stringify(writeConfig.mock.calls)).not.toContain("secret-value");
    expect(operations).toEqual(["stage", "validateCredentials", "lookupOwnerByMobile", "promote", "writeConfig"]);
  });

  it.each([
    ["bot validation failure", robot({ validateCredentials: vi.fn(async () => { throw new Error("validation failed"); }) })],
    ["owner lookup failure", robot({ lookupOwnerByMobile: vi.fn(async () => { throw new Error("Unable to resolve Feishu owner"); }) })],
    ["config write failure", robot()],
  ])("removes staged keys and restores active keys after %s", async (name, gateway) => {
    // Break caught: a failed setup replacing any byte of an existing active binding or leaving staged credentials behind.
    const keychain = new MemoryKeychain();
    const active = installActiveCredentials(keychain);
    const writeConfig = vi.fn(async () => {
      if (name === "config write failure") throw new Error("config write failed");
    });
    const setup = new SetupController({ keychain, robot: gateway, writeConfig, ...setupTransactionOptions() });

    await expect(setup.setup({ appId: "cli-new", appSecret: "new-secret", mobile: "+8613812345678" })).rejects.toThrow();

    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppId)).toBe(false);
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppSecret)).toBe(false);
    expectActiveCredentials(keychain, active);
  });

  it("restores every active credential after a partial promotion failure", async () => {
    // Break caught: a Keychain failure after writing the new App ID leaving a mixed active binding.
    const keychain = new MemoryKeychain();
    const active = installActiveCredentials(keychain);
    keychain.failOn(`set:${KEYCHAIN_SERVICES.appSecret}`, 1);
    const setup = new SetupController({ keychain, robot: robot(), writeConfig: async () => undefined, ...setupTransactionOptions() });

    await expect(setup.setup({ appId: "cli-new", appSecret: "new-secret", mobile: "+8613812345678" })).rejects.toThrow("Credential store unavailable");

    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppId)).toBe(false);
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppSecret)).toBe(false);
    expectActiveCredentials(keychain, active);
  });

  it("surfaces every rollback failure after a partial promotion failure", async () => {
    // Break caught: reporting only the initial Keychain error while hiding failed cleanup or active-key restoration.
    const keychain = new MemoryKeychain();
    const active = installActiveCredentials(keychain);
    keychain.failOn(`set:${KEYCHAIN_SERVICES.appSecret}`, 1);
    keychain.failOn(`set:${KEYCHAIN_SERVICES.appId}`, 2);
    keychain.failOn(`delete:${KEYCHAIN_SERVICES.stagedAppId}`, 1);
    const setup = new SetupController({ keychain, robot: robot(), writeConfig: async () => undefined, ...setupTransactionOptions() });

    let failure: unknown;
    try {
      await setup.setup({ appId: "cli-new", appSecret: "new-secret", mobile: "+8613812345678" });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toHaveLength(2);

    expect(keychain.operations).toContain(`delete:${KEYCHAIN_SERVICES.stagedAppId}`);
    expect(keychain.operations).toContain(`delete:${KEYCHAIN_SERVICES.stagedAppSecret}`);
    expect(keychain.values.get(KEYCHAIN_SERVICES.appId)).toEqual(Buffer.from("cli-new"));
    expect(keychain.values.get(KEYCHAIN_SERVICES.appSecret)).toEqual(active.get(KEYCHAIN_SERVICES.appSecret));
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppId)).toBe(true);
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppSecret)).toBe(false);
  });

  it("pauses, marks unmovable chats, confirms, promotes, reconnects, and resumes replacement", async () => {
    // Break caught: switching credentials before chat migration or leaving ingress paused after a confirmed replacement.
    const keychain = new MemoryKeychain();
    const gateway = robot();
    const setup = new SetupController({ keychain, robot: gateway, writeConfig: vi.fn(async () => undefined), ...setupTransactionOptions() });

    const result = await setup.replaceBot({ appId: "cli_replacement", appSecret: "replacement-secret", ownerOpenId: "ou-owner" });

    expect(result).toEqual({ replaced: true, awaitingManualBot: ["oc-manual"] });
    expect(gateway.pauseIngress).toHaveBeenCalledBefore(gateway.validateCredentials as ReturnType<typeof vi.fn>);
    expect(gateway.addBotToChat).toHaveBeenCalledWith("oc-movable", "cli_replacement");
    expect(gateway.markAwaitingManualBot).toHaveBeenCalledWith("oc-manual");
    expect(gateway.confirmReplacement).toHaveBeenCalledWith({ botOpenId: "ou-new-bot", awaitingManualBot: ["oc-manual"] });
    expect(gateway.reconnect).toHaveBeenCalledBefore(gateway.resumeIngress as ReturnType<typeof vi.fn>);
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppSecret)).toBe(false);
  });

  it("dispatches every non-interactive control command to the local runtime", async () => {
    // Break caught: a CLI printing success without actually pausing, resuming, selecting a project, or diagnosing the bridge.
    const runtime: ControlRuntime = {
      status: vi.fn(async () => ({ state: "connected" })),
      pause: vi.fn(async () => ({ state: "paused" })),
      resume: vi.fn(async () => ({ state: "connected" })),
      project: vi.fn(async (projectKey) => ({ projectKey })),
      doctor: vi.fn(async () => ({ healthy: true })),
    };

    await expect(dispatchControlCommand(["status"], runtime)).resolves.toEqual({ state: "connected" });
    await expect(dispatchControlCommand(["pause"], runtime)).resolves.toEqual({ state: "paused" });
    await expect(dispatchControlCommand(["resume"], runtime)).resolves.toEqual({ state: "connected" });
    await expect(dispatchControlCommand(["project", "project-ref"], runtime)).resolves.toEqual({ projectKey: "project-ref" });
    await expect(dispatchControlCommand(["doctor"], runtime)).resolves.toEqual({ healthy: true });
    expect(CONTROL_COMMANDS).toContain("setup");
    expect(CONTROL_COMMANDS).toContain("replace-bot");
  });

  it("reports the installed bridge socket instead of treating every control error as Codex unavailable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-"));
    const paths = localPaths(root);
    const connect = vi.fn(async () => true);

    await expect(readInstalledBridgeStatus({ paths, connect })).resolves.toEqual({ state: "connected" });
    expect(connect).toHaveBeenCalledWith(path.join(paths.runDirectory, "bridge.sock"));
    await expect(readInstalledBridgeStatus({ paths, connect: async () => false })).resolves.toEqual({ state: "bridge_unavailable" });
  });

  it("reports a live local socket as Feishu-disconnected when inbound health is stale", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-health-"));
    const paths = localPaths(root);
    const stale = {
      version: 1 as const,
      processStartedAt: 1,
      updatedAt: 1,
      websocketState: "connected" as const,
      activeChatCount: 1,
      lastHistoryAttemptAt: 1,
      lastHistorySuccessAt: 1,
      lastInboundMessageAt: null,
    };

    await expect(readInstalledBridgeStatus({
      paths,
      connect: async () => true,
      readInboundHealth: async () => stale,
    })).resolves.toEqual({ state: "feishu_disconnected" });
  });

  it("lists active projects and sends a permission card for the selected task", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-projects-"));
    const paths = localPaths(root);
    await mkdir(paths.runDirectory, { recursive: true });
    const store = SyncStore.open(paths.databasePath);
    store.bindThreadChat({ threadId: "thr-1", chatId: "oc-1", projectKey: "/private/project", cwd: "/private/project", expectedName: "项目 | 任务" });
    store.saveProjectPolicy({ projectKey: "/private/project", accessMode: "read-only" });
    store.close();

    const listed = await runInstalledProject(["--list"], { paths });
    expect(listed).toEqual({ projects: [{ threadId: "thr-1", chatId: "oc-1", name: "项目 | 任务", accessMode: "read-only" }] });
    expect(JSON.stringify(listed)).not.toContain("/private/project");

    const keychain = new MemoryKeychain();
    await keychain.set(KEYCHAIN_SERVICES.appId, Buffer.from("cli-app"));
    await keychain.set(KEYCHAIN_SERVICES.appSecret, Buffer.from("secret-value"));
    await keychain.set(KEYCHAIN_SERVICES.ownerOpenId, Buffer.from("ou-owner"));
    await keychain.set(KEYCHAIN_SERVICES.installNonce, Buffer.from("install-nonce"));
    const createCard = vi.fn(async () => ({ code: 0, data: { card_id: "card-1" } }));
    const createMessage = vi.fn(async () => ({ code: 0, data: { message_id: "om-1" } }));

    await expect(runInstalledProject(["thr-1", "--permissions"], {
      paths,
      keychain,
      createClient: () => ({ cardkit: { v1: { card: { create: createCard } } }, im: { v1: { message: { create: createMessage } } } } as never),
    })).resolves.toEqual({ sent: true });
    expect(createMessage).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ receive_id: "oc-1", msg_type: "interactive" }) }));
  });

  it("runs installed setup from a mobile without writing the App Secret outside Keychain", async () => {
    // Break caught: the installed `setup` command being a placeholder that can never configure the daemon.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-setup-"));
    const keychain = new MemoryKeychain();
    const restart = vi.fn(async () => undefined);
    const result = await runInstalledSetup({
      applicationSupportDirectory: root,
      keychain,
      prompt: vi.fn(async (label) => label === "App ID" ? "cli-app" : "+8613812345678"),
      promptSecret: vi.fn(async () => "secret-value"),
      requestBotInfo: vi.fn(async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } })),
      requestOwnerLookup: vi.fn(async () => ({ code: 0, data: { user_list: [{ user_id: "ou_owner", status: { is_activated: true } }] } })),
      restart,
    });

    expect(result).toEqual({ configured: true });
    expect(restart).toHaveBeenCalledOnce();
    expect(await readFile(path.join(root, "config.json"), "utf8")).toBe('{"botOpenId":"ou-bot"}\n');
    expect(await readFile(path.join(root, "config.json"), "utf8")).not.toContain("secret-value");
    expect(Buffer.from(keychain.values.get(KEYCHAIN_SERVICES.appSecret)!)).toEqual(Buffer.from("secret-value"));
  });

  it("uses the single setup flow to replace a bot, retire old groups, and require fresh user authorization", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-replace-"));
    await writeFile(path.join(root, "config.json"), '{"botOpenId":"ou-old-bot"}\n');
    const store = SyncStore.open(path.join(root, "sync.sqlite"));
    store.bindThreadChat({ threadId: "thr-old", chatId: "oc-old", projectKey: "/private/project", expectedName: "项目 | 旧任务" });
    store.close();
    const keychain = new MemoryKeychain();
    installActiveCredentials(keychain);
    await keychain.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from("old-user-token"));
    const restart = vi.fn(async () => undefined);

    await runInstalledSetup({
      applicationSupportDirectory: root,
      keychain,
      prompt: async (label) => label === "App ID" ? "cli-new" : "+8613812345678",
      promptSecret: async () => "new-secret",
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-new-bot", activate_status: 2 } }),
      requestOwnerLookup: async () => ({ code: 0, data: { user_list: [{ user_id: "ou_owner", status: { is_activated: true } }] } }),
      restart,
    });

    const reopened = SyncStore.open(path.join(root, "sync.sqlite"));
    expect(reopened.findThreadChatMapping("thr-old")?.state).toBe("inactive");
    reopened.close();
    expect(await keychain.get(KEYCHAIN_SERVICES.userOAuth)).toBeNull();
    expect(restart).toHaveBeenCalledOnce();
  });

  it("removes staged keys and preserves active keys when Feishu returns a malformed owner lookup response", async () => {
    // Break caught: malformed official lookup data promoting a new app or overwriting a working active binding.
    const keychain = new MemoryKeychain();
    const active = installActiveCredentials(keychain);

    await expect(runInstalledSetup({
      keychain,
      prompt: async (label) => label === "App ID" ? "cli-new" : "+8613812345678",
      promptSecret: async () => "new-secret",
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } }),
      requestOwnerLookup: async () => ({ code: 0, data: { user_list: [] } }),
      restart: async () => undefined,
    })).rejects.toThrow(/没有找到唯一账号/u);

    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppId)).toBe(false);
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppSecret)).toBe(false);
    expectActiveCredentials(keychain, active);
  });

  it("restores the installed config and active credentials when restart fails", async () => {
    // Break caught: leaving a new owner binding active after the bridge could not restart against it.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-restart-rollback-"));
    const configPath = path.join(root, "config.json");
    const originalConfig = Buffer.from('{"botOpenId":"ou-previous-bot"}\n');
    await writeFile(configPath, originalConfig);
    const keychain = new MemoryKeychain();
    const active = installActiveCredentials(keychain);
    await keychain.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from("old-user-token"));
    const store = SyncStore.open(path.join(root, "sync.sqlite"));
    store.bindThreadChat({ threadId: "thr-old", chatId: "oc-old", projectKey: "/private/project" });
    store.close();

    await expect(runInstalledSetup({
      applicationSupportDirectory: root,
      keychain,
      prompt: async (label) => label === "App ID" ? "cli-new" : "+8613812345678",
      promptSecret: async () => "new-secret",
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-new-bot", activate_status: 2 } }),
      requestOwnerLookup: async () => ({ code: 0, data: { user_list: [{ user_id: "ou_owner", status: { is_activated: true } }] } }),
      restart: async () => { throw new Error("restart failed"); },
    })).rejects.toThrow("restart failed");

    expect(await readFile(configPath)).toEqual(originalConfig);
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppId)).toBe(false);
    expect(keychain.values.has(KEYCHAIN_SERVICES.stagedAppSecret)).toBe(false);
    expectActiveCredentials(keychain, active);
    expect(Buffer.from((await keychain.get(KEYCHAIN_SERVICES.userOAuth))!)).toEqual(Buffer.from("old-user-token"));
    const reopened = SyncStore.open(path.join(root, "sync.sqlite"));
    expect(reopened.findThreadChatMapping("thr-old")?.state).toBe("active");
    reopened.close();
  });

  it("reports only whether all active Keychain credentials are configured", async () => {
    // Break caught: the setup-status probe returning credential values or accepting a partial binding as configured.
    const keychain = new MemoryKeychain();
    keychain.values.set(KEYCHAIN_SERVICES.appId, Buffer.from("cli-app"));
    keychain.values.set(KEYCHAIN_SERVICES.appSecret, Buffer.from("secret-value"));
    keychain.values.set(KEYCHAIN_SERVICES.ownerOpenId, Buffer.from("ou-owner"));

    expect(await readInstalledSetupStatus(keychain)).toEqual({ configured: false });
    keychain.values.set(KEYCHAIN_SERVICES.installNonce, Buffer.from("nonce"));
    const status = await readInstalledSetupStatus(keychain);
    expect(status).toEqual({ configured: true });
    expect(JSON.stringify(status)).not.toMatch(/cli-app|secret-value|ou-owner|nonce/u);
  });

  it("accepts one strict JSON stdin payload and promotes it through the safe setup flow", async () => {
    // Break caught: GUI setup bypassing validation/Keychain promotion or persisting the Secret in config.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-json-setup-"));
    const keychain = new MemoryKeychain();
    const result = await runInstalledSetupJson(JSON.stringify({ appId: "cli-app", appSecret: "secret-value", mobile: "  +8613812345678  " }), {
      applicationSupportDirectory: root,
      keychain,
      requestBotInfo: async () => ({ code: 0, bot: { open_id: "ou-bot", activate_status: 2 } }),
      requestOwnerLookup: async (credentials, mobile) => {
        expect(credentials).toEqual({ appId: "cli-app", appSecret: "secret-value" });
        expect(mobile).toBe("+8613812345678");
        return { code: 0, data: { user_list: [{ user_id: "ou_owner", status: { is_activated: true } }] } };
      },
      restart: async () => undefined,
    });

    expect(result).toEqual({ configured: true });
    expect(Buffer.from(keychain.values.get(KEYCHAIN_SERVICES.appSecret)!)).toEqual(Buffer.from("secret-value"));
    expect(await readFile(path.join(root, "config.json"), "utf8")).toBe('{"botOpenId":"ou-bot"}\n');
  });

  it("rejects malformed JSON setup before staging any credential", async () => {
    // Break caught: unknown, empty, or missing fields reaching Keychain from a compromised menu payload.
    for (const payload of [
      "not-json",
      JSON.stringify({ appId: "", appSecret: "secret", mobile: "+8613812345678" }),
      JSON.stringify({ appId: "app", appSecret: "secret", mobile: "+8613812345678", token: "unexpected" }),
      JSON.stringify({ appId: "app", appSecret: "secret", ownerOpenId: "ou-owner" }),
      JSON.stringify({ appId: "app", appSecret: "secret", mobile: "   " }),
      JSON.stringify({ appId: "app", mobile: "+8613812345678" }),
    ]) {
      const keychain = new MemoryKeychain();
      await expect(runInstalledSetupJson(payload, { keychain })).rejects.toThrow(/Invalid setup request/u);
      expect(keychain.operations).toEqual([]);
    }
  });
});
