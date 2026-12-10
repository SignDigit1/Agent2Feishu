#!/usr/bin/env node

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@larksuiteoapi/node-sdk";
import { SyncStore } from "@codex-feishu/core/store";
import { CredentialManager, KEYCHAIN_SERVICES, KeychainHelperClient, type CredentialStore } from "@codex-feishu/bridge/credentials";
import { createOfficialApprovalCardSender } from "@codex-feishu/bridge/feishu-outbound";
import { bridgeRuntimePaths, type BridgeRuntimePaths } from "@codex-feishu/bridge/runtime-paths";
import { isFeishuInboundHealthy, readFeishuInboundHealth, type FeishuInboundHealthSnapshot } from "@codex-feishu/bridge/feishu-inbound-health";
import { renderProjectModeCard } from "@codex-feishu/feishu/cards/approval-card";
import {
  readNotificationMode,
  writeNotificationMode,
  type NotificationMode,
} from "@codex-feishu/bridge/notification-policy";
import {
  FeishuUserAuth,
  createFeishuAuthorizationUrl,
  type JsonRequest,
} from "@codex-feishu/bridge/feishu-user-auth";
import { normalizeFeishuMobile, parseOwnerLookupResponse, requestOfficialOwnerLookup } from "./owner-lookup.js";
import { SILENT_SDK_LOGGER } from "./sdk-privacy.js";

export const CONTROL_COMMANDS = ["setup", "replace-bot", "notification", "authorize-user", "status", "pause", "resume", "project", "doctor"] as const;
export type ControlCommand = (typeof CONTROL_COMMANDS)[number];

const ACTIVE_KEYCHAIN_SERVICES = [
  KEYCHAIN_SERVICES.appId,
  KEYCHAIN_SERVICES.appSecret,
  KEYCHAIN_SERVICES.ownerOpenId,
  KEYCHAIN_SERVICES.installNonce,
] as const;

export interface ControlRuntime {
  status(): Promise<unknown>;
  pause(): Promise<unknown>;
  resume(): Promise<unknown>;
  project(projectKey: string): Promise<unknown>;
  doctor(): Promise<unknown>;
}

export async function dispatchControlCommand(argv: string[], runtime: ControlRuntime): Promise<unknown> {
  switch (argv[0]) {
    case "status":
      return runtime.status();
    case "pause":
      return runtime.pause();
    case "resume":
      return runtime.resume();
    case "doctor":
      return runtime.doctor();
    case "project": {
      const projectKey = argv[1]?.trim();
      if (!projectKey) throw new Error("project requires a project reference");
      return runtime.project(projectKey);
    }
    default:
      throw new Error(`Unsupported non-interactive command: ${argv[0] ?? "<missing>"}`);
  }
}

export interface RobotSetupGateway {
  validateCredentials(input: { appId: string; appSecret: string }): Promise<{ botOpenId: string }>;
  lookupOwnerByMobile(input: { appId: string; appSecret: string; mobile: string }): Promise<{ ownerOpenId: string }>;
  confirmOwner(input: { ownerOpenId: string; botOpenId: string }): Promise<boolean>;
  pauseIngress(): Promise<void>;
  resumeIngress(): Promise<void>;
  reconnect(): Promise<void>;
  mappedChatIds(): Promise<string[]>;
  addBotToChat(chatId: string, botAppId: string): Promise<boolean>;
  markAwaitingManualBot(chatId: string): Promise<void>;
  confirmReplacement(input: { botOpenId: string; awaitingManualBot: string[] }): Promise<boolean>;
}

export interface SetupControllerOptions {
  keychain: CredentialStore;
  robot: RobotSetupGateway;
  writeConfig(config: { botOpenId: string }): Promise<void>;
  readConfig(): Promise<Uint8Array | null>;
  restoreConfig(config: Uint8Array | null): Promise<void>;
  restart(): Promise<void>;
  createInstallNonce?: () => string;
}

export class SetupController {
  readonly #credentials: CredentialManager;
  readonly #keychain: CredentialStore;
  readonly #robot: RobotSetupGateway;
  readonly #writeConfig: SetupControllerOptions["writeConfig"];
  readonly #readConfig: SetupControllerOptions["readConfig"];
  readonly #restoreConfig: SetupControllerOptions["restoreConfig"];
  readonly #restart: SetupControllerOptions["restart"];
  readonly #createInstallNonce: () => string;

  constructor(options: SetupControllerOptions) {
    this.#credentials = new CredentialManager(options.keychain);
    this.#keychain = options.keychain;
    this.#robot = options.robot;
    this.#writeConfig = options.writeConfig;
    this.#readConfig = options.readConfig;
    this.#restoreConfig = options.restoreConfig;
    this.#restart = options.restart;
    this.#createInstallNonce = options.createInstallNonce ?? randomUUID;
  }

  stageCredentials(input: { appId: string; appSecret: string }): Promise<void> {
    return this.#credentials.stage(input);
  }

  async setup(input: { appId: string; appSecret: string; mobile: string }): Promise<{ botOpenId: string }> {
    const [activeCredentials, priorConfig] = await Promise.all([this.#captureActiveCredentials(), this.#readConfig()]);
    let promotionAttempted = false;
    let configWriteAttempted = false;
    await this.stageCredentials(input);
    try {
      const identity = await this.#robot.validateCredentials({ appId: input.appId, appSecret: input.appSecret });
      const { ownerOpenId } = await this.#robot.lookupOwnerByMobile({ appId: input.appId, appSecret: input.appSecret, mobile: input.mobile });
      promotionAttempted = true;
      await this.#credentials.promote({ ownerOpenId, installNonce: this.#createInstallNonce() });
      configWriteAttempted = true;
      await this.#writeConfig({ botOpenId: identity.botOpenId });
      await this.#restart();
      return identity;
    } catch (error) {
      const rollbackFailures = await this.#rollback({ activeCredentials, priorConfig, promotionAttempted, configWriteAttempted });
      if (rollbackFailures.length > 0) {
        throw new AggregateError(rollbackFailures.map(() => new Error("Setup rollback operation failed")), "Unable to restore the prior Feishu setup");
      }
      throw error;
    }
  }

  async #rollback(input: {
    activeCredentials: Map<string, Uint8Array | null>;
    priorConfig: Uint8Array | null;
    promotionAttempted: boolean;
    configWriteAttempted: boolean;
  }): Promise<unknown[]> {
    const operations: Promise<void>[] = [this.#credentials.discardStaged()];
    if (input.promotionAttempted) operations.push(this.#restoreActiveCredentials(input.activeCredentials));
    if (input.configWriteAttempted) operations.push(this.#restoreConfig(input.priorConfig));
    const results = await Promise.allSettled(operations);
    return results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  }

  async #captureActiveCredentials(): Promise<Map<string, Uint8Array | null>> {
    const entries = await Promise.all(ACTIVE_KEYCHAIN_SERVICES.map(async (service) => [service, await this.#keychain.get(service)] as const));
    return new Map(entries.map(([service, value]) => [service, value?.slice() ?? null]));
  }

  async #restoreActiveCredentials(values: Map<string, Uint8Array | null>): Promise<void> {
    await Promise.all([...values].map(async ([service, value]) => {
      if (value === null) await this.#keychain.delete(service);
      else await this.#keychain.set(service, value);
    }));
  }

  async replaceBot(input: { appId: string; appSecret: string; ownerOpenId: string }): Promise<{ replaced: boolean; awaitingManualBot: string[] }> {
    await this.#robot.pauseIngress();
    let resumed = false;
    try {
      await this.stageCredentials(input);
      const identity = await this.#robot.validateCredentials({ appId: input.appId, appSecret: input.appSecret });
      if (!(await this.#robot.confirmOwner({ ownerOpenId: input.ownerOpenId, botOpenId: identity.botOpenId }))) {
        await this.#credentials.discardStaged();
        return { replaced: false, awaitingManualBot: [] };
      }
      const awaitingManualBot: string[] = [];
      for (const chatId of await this.#robot.mappedChatIds()) {
        if (await this.#robot.addBotToChat(chatId, input.appId)) continue;
        awaitingManualBot.push(chatId);
        await this.#robot.markAwaitingManualBot(chatId);
      }
      if (!(await this.#robot.confirmReplacement({ botOpenId: identity.botOpenId, awaitingManualBot }))) {
        await this.#credentials.discardStaged();
        return { replaced: false, awaitingManualBot };
      }
      await this.#credentials.promote({ ownerOpenId: input.ownerOpenId, installNonce: this.#createInstallNonce() });
      await this.#writeConfig({ botOpenId: identity.botOpenId });
      await this.#robot.reconnect();
      await this.#robot.resumeIngress();
      resumed = true;
      return { replaced: true, awaitingManualBot };
    } finally {
      if (!resumed) await this.#robot.resumeIngress();
    }
  }
}

export interface InstalledSetupOptions {
  applicationSupportDirectory?: string;
  keychain?: CredentialStore;
  prompt?(label: "App ID" | "Feishu Mobile"): Promise<string>;
  promptSecret?(): Promise<string>;
  requestBotInfo?(credentials: { appId: string; appSecret: string }): Promise<unknown>;
  requestOwnerLookup?(credentials: { appId: string; appSecret: string }, mobile: string): Promise<unknown>;
  restart?(): Promise<void>;
}

export interface SetupGuideItem {
  id: "credentials" | "permissions" | "events";
  status: "passed" | "missing" | "warning" | "pending";
  title: string;
  detail: string;
  actionTitle?: string;
  actionUrl?: string;
}

export interface SetupGuideResult {
  validated: true;
  checks: SetupGuideItem[];
}

export interface InstalledSetupCheckOptions {
  requestBotInfo?: (credentials: { appId: string; appSecret: string }) => Promise<unknown>;
  inspectApplication?: (credentials: { appId: string; appSecret: string }) => Promise<SetupInspection>;
}

const REQUIRED_TENANT_SCOPES = [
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
] as const;

const REQUIRED_SCOPE_LABELS: Record<(typeof REQUIRED_TENANT_SCOPES)[number], string> = {
  "application:application:self_manage": "管理应用自身资源",
  "im:chat:create": "创建群聊",
  "im:chat": "获取与更新群组信息",
  "im:chat:readonly": "获取群组信息",
  "im:chat:operate_as_owner": "更新应用创建的群",
  "im:message": "获取群组消息",
  "im:message:send_as_bot": "以机器人身份发消息",
  "im:resource": "获取消息资源",
  "cardkit:card:write": "创建与更新卡片",
  "contact:user.id:readonly": "通过手机号获取用户 ID",
};

const REQUIRED_EVENTS = [
  { type: "im.message.receive_v1", label: "接收消息" },
  { type: "card.action.trigger", label: "卡片回调" },
] as const;

const OPTIONAL_EVENTS = [
  { type: "im.chat.member.bot.deleted_v1", label: "机器人被移出群" },
] as const;

export interface SetupInspection {
  available: boolean;
  currentScopes: string[];
  onlineVersionId: string | null;
  onlineVersion: string | null;
  onlineScopes: string[];
  onlineEvents: string[];
  callbackType: string | null;
  callbacks: string[];
}

class SetupUserError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SetupUserError";
  }
}

export interface InstalledNotificationOptions {
  applicationSupportDirectory?: string;
  restart?(): Promise<void>;
}

export interface InstalledControlOptions {
  paths?: BridgeRuntimePaths;
  keychain?: CredentialStore;
  connect?(socketPath: string): Promise<boolean>;
  readInboundHealth?(runDirectory: string): Promise<FeishuInboundHealthSnapshot | null>;
  createClient?(credentials: { appId: string; appSecret: string }): Pick<Client, "im" | "cardkit">;
}

export interface InstalledProjectSummary {
  threadId: string;
  chatId: string;
  name: string;
  accessMode: "read-only" | "workspace-write" | "full-access";
}

interface AuthorizationCodeReceiverInput {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}

export interface InstalledUserAuthorizationOptions {
  keychain?: CredentialStore;
  redirectUri?: string;
  receiveAuthorizationCode?(input: AuthorizationCodeReceiverInput): Promise<string>;
  requestJson?: JsonRequest;
  restart?(): Promise<void>;
}

const USER_AUTH_REDIRECT_URI = "http://127.0.0.1:48121/oauth/callback";

export async function runInstalledUserAuthorization(
  options: InstalledUserAuthorizationOptions = {},
): Promise<{ authorized: true }> {
  const keychain = options.keychain ?? defaultInstalledKeychain();
  const credentials = await new CredentialManager(keychain).readActive();
  const redirectUri = options.redirectUri ?? USER_AUTH_REDIRECT_URI;
  const state = randomBytes(24).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const authorizationUrl = createFeishuAuthorizationUrl({
    appId: credentials.appId,
    redirectUri,
    state,
    codeChallenge,
  });
  const code = await (options.receiveAuthorizationCode ?? receiveLoopbackAuthorizationCode)({
    authorizationUrl,
    redirectUri,
    state,
  });
  const auth = new FeishuUserAuth({
    store: keychain,
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    requestJson: options.requestJson,
  });
  await auth.exchangeAuthorizationCode({ code, redirectUri, codeVerifier });
  await (options.restart ?? restartInstalledBridge)();
  return { authorized: true };
}

export function receiveLoopbackAuthorizationCode(
  input: AuthorizationCodeReceiverInput,
  openUrl: (url: string) => Promise<unknown> = (url) => runCommand("/usr/bin/open", [url]),
): Promise<string> {
  const callback = new URL(input.redirectUri);
  const port = Number(callback.port || "80");
  if (callback.protocol !== "http:" || callback.hostname !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return Promise.reject(new Error("Invalid local Feishu authorization callback"));
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, code?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      const complete = () => {
        if (error !== null) reject(error);
        else resolve(code!);
      };
      // Browsers keep the callback connection alive after receiving the page.
      // Token exchange must not wait for that unrelated connection to close.
      if (server.listening) {
        server.close();
        server.closeIdleConnections();
      }
      complete();
    };
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", input.redirectUri);
      if (url.pathname !== callback.pathname) {
        response.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get("code");
      if (url.searchParams.get("state") !== input.state || code === null || url.searchParams.has("error")) {
        response.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Authorization failed. You can close this window.");
        finish(new Error("Feishu user authorization failed"));
        return;
      }
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end("Authorization completed. You can close this window.");
      finish(null, code);
    });
    const timeout = setTimeout(() => finish(new Error("Feishu user authorization timed out")), 120_000);
    timeout.unref?.();
    server.once("error", () => finish(new Error("Unable to start the local Feishu authorization callback")));
    server.listen(port, "127.0.0.1", () => {
      void openUrl(input.authorizationUrl).catch((error: Error) => finish(error));
    });
  });
}

export async function runInstalledNotification(
  argv: string[],
  options: InstalledNotificationOptions = {},
): Promise<{ mode: NotificationMode }> {
  const support = options.applicationSupportDirectory ?? path.join(homedir(), "Library", "Application Support", "Codex Feishu Sync");
  const requested = argv.find((value) => !value.startsWith("--"));
  if (requested === undefined) return { mode: await readNotificationMode(support) };
  if (requested !== "smart" && requested !== "always" && requested !== "never") {
    throw new Error("Invalid notification mode");
  }
  await writeNotificationMode(support, requested);
  await (options.restart ?? restartInstalledBridge)();
  return { mode: requested };
}

export async function readInstalledSetupStatus(store: CredentialStore): Promise<{ configured: boolean }> {
  const values = await Promise.all([
    store.get(KEYCHAIN_SERVICES.appId),
    store.get(KEYCHAIN_SERVICES.appSecret),
    store.get(KEYCHAIN_SERVICES.ownerOpenId),
    store.get(KEYCHAIN_SERVICES.installNonce),
  ]);
  return { configured: values.every((value) => value !== null && value.byteLength > 0) };
}

export async function runInstalledSetupJson(text: string, options: InstalledSetupOptions = {}): Promise<{ configured: true }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid setup request");
  }
  if (!isStrictSetupInput(parsed)) throw new Error("Invalid setup request");
  return runInstalledSetup({
    ...options,
    prompt: async (label) => label === "App ID" ? parsed.appId : parsed.mobile,
    promptSecret: async () => parsed.appSecret,
  });
}

export async function runInstalledSetupCheckJson(text: string, options: InstalledSetupCheckOptions = {}): Promise<SetupGuideResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SetupUserError("invalid_request", "请输入有效的 App ID 和 App Secret。");
  }
  if (!isStrictSetupCheckInput(parsed)) {
    throw new SetupUserError("invalid_request", "请输入有效的 App ID 和 App Secret。");
  }
  await validateBotCredentials(parsed, options.requestBotInfo ?? requestOfficialBotInfo);
  const inspection = await (options.inspectApplication ?? requestOfficialSetupInspection)(parsed);
  return setupGuideFor(parsed.appId, inspection);
}

function isStrictSetupCheckInput(value: unknown): value is { appId: string; appSecret: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "appId,appSecret") return false;
  return [record.appId, record.appSecret].every((field) => typeof field === "string" && field.trim() !== "");
}

function setupGuideFor(appId: string, inspection: SetupInspection): SetupGuideResult {
  const appRoot = `https://open.feishu.cn/app/${encodeURIComponent(appId)}`;
  const permissionQuery = new URLSearchParams({
    q: REQUIRED_TENANT_SCOPES.join(","),
    op_from: "openapi",
    token_type: "tenant",
  });
  const permissionUrl = `${appRoot}/auth?${permissionQuery.toString()}`;
  if (!inspection.available) {
    return {
      validated: true,
      checks: [
        { id: "credentials", status: "passed", title: "应用凭证与机器人", detail: "已验证，机器人已启用" },
        {
          id: "permissions",
          status: "missing",
          title: "应用权限",
          detail: "无法读取配置状态。请先开通 管理应用自身资源（application:application:self_manage），然后重新检测。",
          actionTitle: "去配置",
          actionUrl: permissionUrl,
        },
        { id: "events", status: "pending", title: "事件与回调", detail: "开通上方检测权限后自动检查", actionTitle: "查看配置", actionUrl: `${appRoot}/event` },
      ],
    };
  }

  const effectiveScopes = new Set(inspection.onlineScopes);
  const missingScopes = REQUIRED_TENANT_SCOPES.filter((scope) => !effectiveScopes.has(scope));
  const effectiveEvents = new Set([
    ...inspection.onlineEvents,
    ...inspection.callbacks,
  ]);
  const missingEvents = REQUIRED_EVENTS.filter((event) => !effectiveEvents.has(event.type));
  const missingOptionalEvents = OPTIONAL_EVENTS.filter((event) => !effectiveEvents.has(event.type));
  const permissionDetail = missingScopes.length === 0
    ? `已开通全部 ${REQUIRED_TENANT_SCOPES.length} 项：${REQUIRED_TENANT_SCOPES.map((scope) => REQUIRED_SCOPE_LABELS[scope]).join("、")}`
    : `缺少：${missingScopes.map((scope) => `${REQUIRED_SCOPE_LABELS[scope]}（${scope}）`).join("、")}`;
  const coreEventsPassed = missingEvents.length === 0 && inspection.callbackType === "websocket";
  const eventStatus: SetupGuideItem["status"] = !coreEventsPassed
    ? "missing"
    : missingOptionalEvents.length > 0
      ? "warning"
      : "passed";
  const eventDetail = [
    inspection.callbackType === "websocket" ? "接收方式：✓ 长连接" : "接收方式：✕ 未启用长连接",
    "核心事件：",
    ...REQUIRED_EVENTS.map((event) => `  ${effectiveEvents.has(event.type) ? "✓" : "✕"} ${event.label}（${event.type}）`),
    "可选事件：",
    ...OPTIONAL_EVENTS.map((event) => `  ${effectiveEvents.has(event.type) ? "✓" : "!"} ${event.label}（${event.type}）${effectiveEvents.has(event.type) ? "" : "— 未订阅"}`),
    missingOptionalEvents.length > 0 ? "  仅影响离群后的自动清理，不影响正常收发。" : null,
  ].filter((line): line is string => line !== null).join("\n");

  return {
    validated: true,
    checks: [
      { id: "credentials", status: "passed", title: "应用凭证与机器人", detail: "已验证，机器人已启用" },
      {
        id: "permissions",
        status: missingScopes.length === 0 ? "passed" : "missing",
        title: "应用权限",
        detail: permissionDetail,
        actionTitle: missingScopes.length === 0 ? "查看权限" : "去配置",
        actionUrl: permissionUrl,
      },
      {
        id: "events",
        status: eventStatus,
        title: "事件与回调",
        detail: eventDetail,
        actionTitle: coreEventsPassed ? "查看事件" : "去配置",
        actionUrl: `${appRoot}/event`,
      },
    ],
  };
}

function isStrictSetupInput(value: unknown): value is { appId: string; appSecret: string; mobile: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "appId,appSecret,mobile") return false;
  return [record.appId, record.appSecret, record.mobile].every((field) => typeof field === "string" && field.trim() !== "");
}

export async function runInstalledSetup(options: InstalledSetupOptions = {}): Promise<{ configured: true }> {
  const support = options.applicationSupportDirectory ?? path.join(homedir(), "Library", "Application Support", "Codex Feishu Sync");
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const keychain = options.keychain ?? new KeychainHelperClient(path.resolve(moduleDirectory, "../bin/codex-feishu-keychain"));
  const prompt = options.prompt ?? promptText;
  const appId = (await prompt("App ID")).trim();
  const appSecret = await (options.promptSecret ?? promptHiddenSecret)();
  let mobile: string;
  try {
    mobile = normalizeFeishuMobile(await prompt("Feishu Mobile"));
  } catch {
    throw new SetupUserError("invalid_mobile", "手机号格式不正确。中国大陆手机号请输入 11 位数字，海外手机号请包含 + 国家/地区代码。");
  }
  if (!appId || !appSecret.trim()) throw new Error("App ID, App Secret, and Feishu Mobile are required");
  const requestBotInfo = options.requestBotInfo ?? requestOfficialBotInfo;
  const requestOwnerLookup = options.requestOwnerLookup ?? requestOfficialOwnerLookup;
  const configPath = path.join(support, "config.json");
  const previousConfig = await readInstalledConfig(configPath);
  const previousBotOpenId = installedBotOpenId(previousConfig);
  const restart = options.restart ?? restartInstalledBridge;
  let nextBotOpenId: string | null = null;
  const controller = new SetupController({
    keychain,
    robot: {
      validateCredentials: async (credentials) => validateBotCredentials(credentials, requestBotInfo),
      lookupOwnerByMobile: async ({ appId, appSecret, mobile: ownerMobile }) => {
        let response: unknown;
        try {
          response = await requestOwnerLookup({ appId, appSecret }, ownerMobile);
        } catch {
          throw new SetupUserError("owner_permission", "无法查询手机号。请开通 contact:user.id:readonly，并确认通讯录权限范围包含你的账号。");
        }
        try {
          return parseOwnerLookupResponse(response);
        } catch {
          const code = typeof response === "object" && response !== null && "code" in response
            ? (response as { code?: unknown }).code
            : undefined;
          if (code !== 0) {
            throw new SetupUserError("owner_permission", "无法查询手机号。请开通 contact:user.id:readonly，并确认通讯录权限范围包含你的账号。");
          }
          throw new SetupUserError("owner_not_found", "没有找到唯一账号。请检查手机号，并确认通讯录权限范围包含你的账号。");
        }
      },
      confirmOwner: async () => false,
      pauseIngress: async () => undefined,
      resumeIngress: async () => undefined,
      reconnect: async () => undefined,
      mappedChatIds: async () => [],
      addBotToChat: async () => false,
      markAwaitingManualBot: async () => undefined,
      confirmReplacement: async () => false,
    },
    writeConfig: async (config) => {
      nextBotOpenId = config.botOpenId;
      await writeInstalledConfig(support, Buffer.from(`${JSON.stringify(config)}\n`, "utf8"));
    },
    readConfig: async () => readInstalledConfig(configPath),
    restoreConfig: async (config) => restoreInstalledConfig(support, configPath, config),
    restart: async () => {
      const botChanged = previousConfig !== null && previousBotOpenId !== nextBotOpenId;
      if (!botChanged) return restart();
      const previousUserOAuth = await keychain.get(KEYCHAIN_SERVICES.userOAuth);
      const store = SyncStore.open(path.join(support, "sync.sqlite"));
      let deactivatedChatIds: string[] = [];
      try {
        deactivatedChatIds = store.deactivateActiveChatMappings();
        await keychain.delete(KEYCHAIN_SERVICES.userOAuth);
        await restart();
      } catch (error) {
        const rollback = await Promise.allSettled([
          Promise.resolve().then(() => store.reactivateChatMappings(deactivatedChatIds)),
          previousUserOAuth === null
            ? keychain.delete(KEYCHAIN_SERVICES.userOAuth)
            : keychain.set(KEYCHAIN_SERVICES.userOAuth, previousUserOAuth),
        ]);
        const failures = rollback.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (failures.length > 0) throw new AggregateError([error, ...failures], "Unable to restore the prior bot mapping state");
        throw error;
      } finally {
        store.close();
      }
    },
  });
  await controller.setup({ appId, appSecret, mobile });
  return { configured: true as const };
}

function installedBotOpenId(contents: Uint8Array | null): string | null {
  if (contents === null) return null;
  try {
    const parsed = JSON.parse(Buffer.from(contents).toString("utf8")) as { botOpenId?: unknown };
    return typeof parsed.botOpenId === "string" && parsed.botOpenId.length > 0 ? parsed.botOpenId : null;
  } catch {
    return null;
  }
}

async function writeInstalledConfig(support: string, contents: Uint8Array): Promise<void> {
  await mkdir(support, { recursive: true, mode: 0o700 });
  const temporary = path.join(support, `.config-${randomUUID()}.json`);
  await writeFile(temporary, contents, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path.join(support, "config.json"));
}

async function readInstalledConfig(configPath: string): Promise<Uint8Array | null> {
  try {
    return await readFile(configPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function restoreInstalledConfig(support: string, configPath: string, contents: Uint8Array | null): Promise<void> {
  if (contents !== null) return writeInstalledConfig(support, contents);
  try {
    await unlink(configPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function parseBotInfo(value: unknown): { botOpenId: string } {
  const response = value as { code?: unknown; bot?: { open_id?: unknown; activate_status?: unknown } };
  if (response.code !== 0 || typeof response.bot?.open_id !== "string" || response.bot.open_id === "") {
    throw new SetupUserError("credentials", "App ID 或 App Secret 无效，或机器人能力尚未启用。");
  }
  if (response.bot.activate_status !== 2) throw new SetupUserError("bot_inactive", "机器人尚未在当前企业启用，请先完成应用发布或管理员审核。");
  return { botOpenId: response.bot.open_id };
}

async function validateBotCredentials(
  credentials: { appId: string; appSecret: string },
  request: (credentials: { appId: string; appSecret: string }) => Promise<unknown>,
): Promise<{ botOpenId: string }> {
  try {
    return parseBotInfo(await request(credentials));
  } catch (error) {
    if (error instanceof SetupUserError) throw error;
    throw new SetupUserError("credentials", "无法验证应用。请检查 App ID、App Secret、网络和机器人能力。");
  }
}

async function requestOfficialBotInfo(credentials: { appId: string; appSecret: string }): Promise<unknown> {
  const client = new Client({ ...credentials, logger: SILENT_SDK_LOGGER });
  return client.request({ method: "GET", url: "https://open.feishu.cn/open-apis/bot/v3/info" });
}

async function requestOfficialSetupInspection(credentials: { appId: string; appSecret: string }): Promise<SetupInspection> {
  const unavailable: SetupInspection = {
    available: false,
    currentScopes: [],
    onlineVersionId: null,
    onlineVersion: null,
    onlineScopes: [],
    onlineEvents: [],
    callbackType: null,
    callbacks: [],
  };
  try {
    const client = new Client({ ...credentials, logger: SILENT_SDK_LOGGER });
    const applicationResponse = await client.application.v6.application.get({
      path: { app_id: "me" },
      params: { lang: "zh_cn", user_id_type: "open_id" },
    });
    const application = asRecord(asRecord(applicationResponse).data)?.app;
    if (!isRecordValue(application)) return unavailable;
    const onlineVersionId = stringValue(application.online_version_id);
    const callbackInfo = isRecordValue(application.callback_info) ? application.callback_info : {};
    const base: SetupInspection = {
      available: true,
      currentScopes: scopeIds(application.scopes),
      onlineVersionId,
      onlineVersion: null,
      onlineScopes: [],
      onlineEvents: [],
      callbackType: stringValue(callbackInfo.callback_type),
      callbacks: stringArray(callbackInfo.subscribed_callbacks),
    };
    if (onlineVersionId === null) return base;
    const versionResponse = await client.application.v6.applicationAppVersion.get({
      path: { app_id: "me", version_id: onlineVersionId },
      params: { lang: "zh_cn", user_id_type: "open_id" },
    });
    const version = asRecord(asRecord(versionResponse).data)?.app_version;
    if (!isRecordValue(version)) return base;
    return {
      ...base,
      onlineVersion: stringValue(version.version),
      onlineScopes: scopeIds(version.scopes),
      onlineEvents: Array.isArray(version.event_infos)
        ? version.event_infos.flatMap((item) => isRecordValue(item) && typeof item.event_type === "string" ? [item.event_type] : [])
        : [],
    };
  } catch {
    return unavailable;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecordValue(value) ? value : {};
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function scopeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string" && item.length > 0) return [item];
    if (isRecordValue(item) && typeof item.scope === "string" && item.scope.length > 0) return [item.scope];
    return [];
  });
}

async function promptText(label: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await readline.question(`${label}: `);
  } finally {
    readline.close();
  }
}

async function promptHiddenSecret(): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") return promptText("App Secret");
  process.stdout.write("App Secret: ");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer) => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\r" || character === "\n") return finish();
        if (character === "\u0003") return finish(new Error("Setup cancelled"));
        if (character === "\u007f") value = value.slice(0, -1);
        else value += character;
      }
    };
    process.stdin.on("data", onData);
  });
}

function restartInstalledBridge(): Promise<void> {
  return runCommand("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 0}/com.codex-feishu-sync.bridge`]);
}

function runCommand(executable: string, arguments_: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, { stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`${path.basename(executable)} failed (${code ?? "signal"})`)));
  });
}

function probeInstalledBridge(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => finish(false), 500);
    timer.unref();
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function readInstalledBridgeStatus(options: InstalledControlOptions = {}): Promise<{ state: "connected" | "feishu_disconnected" | "bridge_unavailable" }> {
  const paths = options.paths ?? bridgeRuntimePaths();
  const connected = await (options.connect ?? probeInstalledBridge)(path.join(paths.runDirectory, "bridge.sock"));
  if (!connected) return { state: "bridge_unavailable" };
  const health = await (options.readInboundHealth ?? readFeishuInboundHealth)(paths.runDirectory);
  return { state: health === null || isFeishuInboundHealthy(health) ? "connected" : "feishu_disconnected" };
}

function installedProjectRef(projectKey: string): string {
  return `project:${createHash("sha256").update(projectKey).digest("hex")}`;
}

export async function runInstalledProject(argv: string[], options: InstalledControlOptions = {}): Promise<{ projects: InstalledProjectSummary[] } | { sent: true }> {
  const paths = options.paths ?? bridgeRuntimePaths();
  const store = SyncStore.open(paths.databasePath);
  try {
    const mappings = store.listActiveThreadChatMappings();
    if (argv.length === 0 || argv[0] === "--list") {
      return {
        projects: mappings.map((mapping) => ({
          threadId: mapping.threadId,
          chatId: mapping.chatId,
          name: mapping.expectedName?.trim() || "未命名任务",
          accessMode: store.findProjectPolicy(mapping.projectKey)?.accessMode ?? "workspace-write",
        })),
      };
    }
    const threadId = argv[0]?.trim();
    if (!threadId || !argv.includes("--permissions")) throw new Error("project requires a selected task and --permissions");
    const mapping = mappings.find((candidate) => candidate.threadId === threadId);
    if (mapping === undefined) throw new Error("Selected task is no longer active");
    const policy = store.findProjectPolicy(mapping.projectKey) ?? store.saveProjectPolicy({ projectKey: mapping.projectKey, accessMode: "workspace-write" });
    const keychain = options.keychain ?? defaultInstalledKeychain();
    const credentials = await new CredentialManager(keychain).readActive();
    const client = (options.createClient ?? ((input) => new Client({ ...input, logger: SILENT_SDK_LOGGER })))(credentials);
    await createOfficialApprovalCardSender(client)({
      chatId: mapping.chatId,
      card: renderProjectModeCard({ threadId: mapping.threadId, projectRef: installedProjectRef(mapping.projectKey), currentMode: policy.accessMode }),
      idempotencyKey: `menu-project-mode:${mapping.threadId}:${Date.now()}`,
    });
    return { sent: true };
  } finally {
    store.close();
  }
}

export interface MacOSFolderPermissionPreflight {
  folders: Array<{
    id: "desktop" | "documents" | "downloads";
    name: "桌面" | "文稿" | "下载";
    status: "granted" | "denied" | "unavailable" | "error";
  }>;
  allGranted: boolean;
}

export async function preflightMacOSFolderPermissions(options: {
  homeDirectory?: string;
  readDirectory?(directory: string): Promise<unknown>;
} = {}): Promise<MacOSFolderPermissionPreflight> {
  const home = options.homeDirectory ?? homedir();
  const readDirectory = options.readDirectory ?? readdir;
  const targets = [
    { id: "desktop" as const, name: "桌面" as const, directory: path.join(home, "Desktop") },
    { id: "documents" as const, name: "文稿" as const, directory: path.join(home, "Documents") },
    { id: "downloads" as const, name: "下载" as const, directory: path.join(home, "Downloads") },
  ];
  const folders: MacOSFolderPermissionPreflight["folders"] = [];
  for (const target of targets) {
    try {
      await readDirectory(target.directory);
      folders.push({ id: target.id, name: target.name, status: "granted" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const status = code === "EPERM" || code === "EACCES"
        ? "denied"
        : code === "ENOENT" ? "unavailable" : "error";
      folders.push({ id: target.id, name: target.name, status });
    }
  }
  return {
    folders,
    allGranted: folders.every((folder) => folder.status === "granted" || folder.status === "unavailable"),
  };
}

export async function main(argv = process.argv.slice(2), runtime?: ControlRuntime): Promise<void> {
  const command = argv[0];
  if (!CONTROL_COMMANDS.includes(command as ControlCommand)) {
    process.stderr.write(`Usage: codex-feishu-ctl <${CONTROL_COMMANDS.join("|")}>\n`);
    process.exitCode = 2;
    return;
  }
  if (command === "setup" || command === "replace-bot") {
    if (command === "setup") {
      try {
        const keychain = defaultInstalledKeychain();
        if (argv.includes("--status")) {
          process.stdout.write(`${JSON.stringify(await readInstalledSetupStatus(keychain))}\n`);
          return;
        }
        if (argv.includes("--check-json-stdin")) {
          process.stdout.write(`${JSON.stringify(await runInstalledSetupCheckJson(await readBoundedStdin()))}\n`);
          return;
        }
        const result = argv.includes("--json-stdin")
          ? await runInstalledSetupJson(await readBoundedStdin(), { keychain })
          : await runInstalledSetup({ keychain });
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return;
      } catch (error) {
        const failure = error instanceof SetupUserError
          ? { code: error.code, message: error.message }
          : { code: "setup_failed", message: "连接失败，请检查飞书后台配置后重试。" };
        process.stderr.write(`${JSON.stringify(failure)}\n`);
        process.exitCode = 1;
        return;
      }
    }
    process.stderr.write("replace-bot is not available until the bridge control channel is connected\n");
    process.exitCode = 1;
    return;
  }
  if (command === "notification") {
    process.stdout.write(`${JSON.stringify(await runInstalledNotification(argv.slice(1)))}\n`);
    return;
  }
  if (command === "authorize-user") {
    process.stdout.write(`${JSON.stringify(await runInstalledUserAuthorization())}\n`);
    return;
  }
  if (!runtime && command === "status") {
    process.stdout.write(`${JSON.stringify(await readInstalledBridgeStatus())}\n`);
    return;
  }
  if (!runtime && command === "project") {
    process.stdout.write(`${JSON.stringify(await runInstalledProject(argv.slice(1).filter((value) => value !== "--json")))}\n`);
    return;
  }
  if (!runtime) {
    process.stderr.write("Local bridge control runtime is unavailable\n");
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(await dispatchControlCommand(argv, runtime))}\n`);
}

function defaultInstalledKeychain(): CredentialStore {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  return new KeychainHelperClient(process.env.CODEX_FEISHU_KEYCHAIN_HELPER ?? path.resolve(moduleDirectory, "../bin/codex-feishu-keychain"));
}

function readBoundedStdin(maxBytes = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    process.stdin.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        process.stdin.destroy();
        reject(new Error("Invalid setup request"));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.once("error", () => reject(new Error("Invalid setup request")));
  });
}

const entryPoint = process.argv[1];
if (entryPoint && realpathSync(entryPoint) === realpathSync(fileURLToPath(import.meta.url))) {
  await main().catch(() => {
    process.stderr.write("Unable to configure Codex Feishu Sync. Check the Feishu app settings and try again.\n");
    process.exitCode = 1;
  });
}
