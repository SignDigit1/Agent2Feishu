import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  AntigravityConversationClient,
  endpointFromEnvironment,
  readEndpointFile,
  type AntigravityEndpoint,
} from "@codex-feishu/antigravity/conversation-service";
import { AntigravityInboundAdapter } from "@codex-feishu/antigravity/inbound-adapter";
import { sendMessageViaSidecar } from "@codex-feishu/antigravity/sidecar-client";
import { SyncStore } from "@codex-feishu/core/store";
import { FeishuChannelAdapter } from "@codex-feishu/feishu/channel";
import { FeishuGroups, createOfficialFeishuGroupApi } from "@codex-feishu/feishu/groups";
import { ANTIGRAVITY_AVATAR_BADGE, type AgentAvatarBadge } from "@codex-feishu/feishu/project-avatar";
import {
  cleanupAbandonedAttachments,
  cleanupAttachments,
  createOfficialAttachmentResourceFetcher,
  downloadAttachments,
  preflightAttachments,
} from "@codex-feishu/feishu/media";
import { Client, EventDispatcher, WSClient, type Logger } from "@larksuiteoapi/node-sdk";

import {
  AntigravityFileCredentialStore,
  antigravityLsEndpointPath,
  antigravityRuntimePaths,
  antigravitySidecarSocketPath,
  findPreviousGroupConversations,
  readAntigravityBridgeConfig,
  rebindChainedConversationInStore,
  saveAntigravityOwnerOpenId,
} from "./antigravity-runtime.js";
import { createOfficialFeishuQuotedMessageResolver } from "./feishu-history-poller.js";
import { createOfficialDesktopOutboundSender, isDesktopMirrorText, markDesktopMirrorText } from "./feishu-outbound.js";
import { FeishuUserAuth } from "./feishu-user-auth.js";
import { InboundRunner } from "./inbound-runner.js";
import { startBridge, type RunningBridge } from "./main.js";
import { readNotificationMode, shouldMentionOwner, type NotificationMode } from "./notification-policy.js";
import type { BridgeRuntimePaths } from "./runtime-paths.js";

const ignoreSdkLog = (): void => undefined;
const SILENT_SDK_LOGGER: Logger = Object.freeze({
  error: ignoreSdkLog,
  warn: ignoreSdkLog,
  info: ignoreSdkLog,
  debug: ignoreSdkLog,
  trace: ignoreSdkLog,
});

export interface AntigravityBridgeOptions {
  installationNonce: string;
  ownerOpenId: string;
  botOpenId: string;
  credentials: { appId: string; appSecret: string };
  paths?: BridgeRuntimePaths;
  notificationMode?: NotificationMode;
  readLockState?: () => Promise<boolean>;
  endpoint?: AntigravityEndpoint;
  resolveEndpoint?: () => Promise<AntigravityEndpoint | null> | AntigravityEndpoint | null;
  defaultModel?: string;
  relayPollIntervalMs?: number;
  relayCleanupTimeoutMs?: number;
  chatNamePrefix?: string;
  agentBadge?: AgentAvatarBadge | null;
  userAuth?: Pick<FeishuUserAuth, "hasAuthorization" | "muteChat" | "sendTextMessage"> &
    Partial<Pick<FeishuUserAuth, "updateChatDescription">>;
  fetchImpl?: typeof fetch;
  createClient?: (credentials: { appId: string; appSecret: string }) => Pick<Client, "im" | "cardkit" | "request">;
  createChannel?: (
    input: ConstructorParameters<typeof FeishuChannelAdapter>[0],
  ) => Pick<FeishuChannelAdapter, "connect" | "close">;
  warn?: (message: string) => void;
}

/**
 * Starts a dedicated, isolated Feishu bridge instance backed by Antigravity's
 * documented `ConversationService` + `hooks.json` lifecycle events.
 *
 * Uses a separate Feishu bot, separate SQLite store, and separate Unix socket
 * under `Antigravity Feishu Sync`, never interfering with `Codex Feishu Sync`.
 */
export async function startAntigravityBridge(options: AntigravityBridgeOptions): Promise<RunningBridge> {
  const paths = options.paths ?? antigravityRuntimePaths();
  await mkdir(paths.applicationSupportDirectory, { recursive: true, mode: 0o700 });
  const store = SyncStore.open(paths.databasePath);
  const endpointFile = antigravityLsEndpointPath(paths);

  const client = new AntigravityConversationClient({
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    resolveEndpoint:
      options.resolveEndpoint ??
      (async () => endpointFromEnvironment() ?? (await readEndpointFile(endpointFile))),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  const feishuClient = (
    options.createClient ??
    ((credentials) =>
      new Client({
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        logger: SILENT_SDK_LOGGER,
      }))
  )(options.credentials);

  const attachmentRoot = path.join(paths.applicationSupportDirectory, "attachments");
  const fetchAttachment = createOfficialAttachmentResourceFetcher(feishuClient);
  await cleanupAbandonedAttachments(attachmentRoot);

  const userAuth = options.userAuth;
  const hasUserAuth = userAuth !== undefined ? await userAuth.hasAuthorization().catch(() => false) : false;

  const groups = new FeishuGroups({
    store,
    api: createOfficialFeishuGroupApi(feishuClient, { botOpenId: options.botOpenId }),
    ownerOpenId: options.ownerOpenId,
    chatNamePrefix: options.chatNamePrefix ?? "[AG]",
    agentBadge: options.agentBadge === undefined ? ANTIGRAVITY_AVATAR_BADGE : options.agentBadge,
    ...(hasUserAuth && userAuth?.updateChatDescription
      ? { updateChatDescriptionAsUser: (chatId: string, description: string) => userAuth.updateChatDescription!(chatId, description) }
      : {}),
    warn: options.warn,
  });

  // Track recent Feishu inbound texts so `--as-user` desktop bubbles don't echo back into Feishu.
  const recentFeishuInbounds: Array<{ chatId: string; text: string; expiresAt: number }> = [];
  const consumeRecentFeishuInbound = (chatId: string, text: string): boolean => {
    const now = Date.now();
    const normalized = text.trim();
    for (let i = recentFeishuInbounds.length - 1; i >= 0; i -= 1) {
      if (recentFeishuInbounds[i]!.expiresAt <= now) {
        recentFeishuInbounds.splice(i, 1);
      }
    }
    const idx = recentFeishuInbounds.findIndex((item) => item.chatId === chatId && item.text === normalized);
    if (idx === -1) return false;
    recentFeishuInbounds.splice(idx, 1);
    return true;
  };

  const notificationMode = options.notificationMode ?? "always";
  const sender = createOfficialDesktopOutboundSender(feishuClient, store, {
    ownerOpenId: options.ownerOpenId,
    shouldMentionOwner: () => shouldMentionOwner(notificationMode, options.readLockState),
    ...(hasUserAuth && userAuth
      ? {
          ensureChatMuted: (chatId: string) => userAuth.muteChat(chatId),
          sendDesktopRequestAsUser: async (input: { chatId: string; text: string; uuid: string }) => {
            if (consumeRecentFeishuInbound(input.chatId, input.text)) {
              return { messageId: `feishu-inbound-dedup-${input.uuid}` };
            }
            return userAuth.sendTextMessage(input.chatId, markDesktopMirrorText(input.text), input.uuid);
          },
          onMuteError: () => options.warn?.("Unable to mute the Feishu task chat; message delivery continues"),
        }
      : {}),
  });

  const sidecarSocketPath = antigravitySidecarSocketPath(paths);
  const inboundAdapter = new AntigravityInboundAdapter({
    client,
    ...(options.defaultModel ? { defaultModel: options.defaultModel } : {}),
    ...(options.relayPollIntervalMs !== undefined ? { relayPollIntervalMs: options.relayPollIntervalMs } : {}),
    ...(options.relayCleanupTimeoutMs !== undefined ? { relayCleanupTimeoutMs: options.relayCleanupTimeoutMs } : {}),
    continueConversation: ({ conversationId, promptText }) =>
      sendMessageViaSidecar({
        socketPath: sidecarSocketPath,
        conversationId,
        promptText,
      }),
    preferDirectDelivery: true,
    findFallbackConversations: (deletedId) => findPreviousGroupConversations(paths.databasePath, deletedId),
    onConversationChained: (event) => {
      rebindChainedConversationInStore(store, event);
    },
  });

  const inboundRunner = new InboundRunner({
    store,
    codex: inboundAdapter,
    compatibility: { mode: "full" },
    sender,
    media: {
      preflightAttachments,
      downloadAttachments: (message, turnId) =>
        downloadAttachments(message, { tempRoot: attachmentRoot, turnId, fetchResource: fetchAttachment }),
      cleanupAttachments: (turnId) => cleanupAttachments(turnId, attachmentRoot),
    },
  });

  let channel: Pick<FeishuChannelAdapter, "connect" | "close"> | undefined;
  const bridge = await startBridge({
    store,
    threadReader: client,
    compatibility: { mode: "full" },
    groups,
    sender,
    installationNonce: options.installationNonce,
    runDirectory: paths.runDirectory,
    ...(options.warn ? { warn: options.warn } : {}),
    onClose: async () => {
      inboundAdapter.close();
      await channel?.close().catch(() => undefined);
      store.close();
    },
  });

  const resolveQuotedMessage = createOfficialFeishuQuotedMessageResolver(feishuClient);

  channel = (options.createChannel ?? ((input) => new FeishuChannelAdapter(input)))({
    appId: options.credentials.appId,
    appSecret: options.credentials.appSecret,
    ownerOpenId: options.ownerOpenId,
    botOpenId: options.botOpenId,
    mappingLookup: store,
    resolveQuotedMessage,
    handlers: {
      message: async (message) => {
        if (isDesktopMirrorText(message.text)) return;
        const active = store.findActiveThreadByChatId(message.chatId);
        if (active === null) return;
        if (store.findProjectPolicy(active.projectKey) === null) {
          store.saveProjectPolicy({ projectKey: active.projectKey, accessMode: "workspace-write" });
        }
        // Record this Feishu message briefly so the `--as-user` desktop bubble
        // doesn't echo a duplicate request back into the same Feishu group.
        recentFeishuInbounds.push({
          chatId: message.chatId,
          text: message.text.trim(),
          expiresAt: Date.now() + 30_000,
        });
        // Direct sidecar fast-path for text messages: Antigravity's native
        // `agentapi send-message --as-user` queues concurrent user turns on its own
        // without waiting for a prior `Stop` hook to clear `InboundRunner`'s
        // single-turn SQLite lock.
        if (message.attachments.length === 0 && message.text.trim().length > 0) {
          const dedupKey = `ag-sidecar-msg:${message.messageId}`;
          if (store.findOutboundIntent(dedupKey) !== null) return;
          try {
            const result = await sendMessageViaSidecar({
              socketPath: sidecarSocketPath,
              conversationId: active.threadId,
              promptText: message.text.trim(),
            });
            store.recordOutboundIntent({
              idempotencyKey: dedupKey,
              kind: "antigravity-sidecar-inbound",
              payload: { messageId: message.messageId, threadId: active.threadId, turnId: result.turnId },
            });
            store.completeOutboundIntent(dedupKey, result);
            return;
          } catch {
            // Sidecar unavailable or conversation deleted; fall back to InboundRunner below.
          }
        }
        await inboundRunner.onMessage(message);
      },
    },
  });

  await channel.connect();

  return {
    orchestrator: bridge.orchestrator,
    inboundRunner,
    close: () => bridge.close(),
  };
}

async function waitForFirstOwnerMessage(credentials: { appId: string; appSecret: string }): Promise<string> {
  const client = new Client({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    logger: SILENT_SDK_LOGGER,
  });
  const wsClient = new WSClient({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    logger: SILENT_SDK_LOGGER,
  });

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, openId?: string) => {
      if (settled) return;
      settled = true;
      wsClient.close({ force: true });
      if (error) reject(error);
      else resolve(openId!);
    };

    const dispatcher = new EventDispatcher({}).register({
      "im.message.receive_v1": async (data: unknown) => {
        const event = data as {
          sender?: { sender_id?: { open_id?: string }; sender_type?: string };
          message?: { message_id?: string };
        };
        const openId = event?.sender?.sender_id?.open_id?.trim();
        if (!openId || event?.sender?.sender_type === "app") return;
        const messageId = event?.message?.message_id;
        if (messageId) {
          await client.im.v1.message
            .reply({
              path: { message_id: messageId },
              data: {
                msg_type: "text",
                content: JSON.stringify({
                  text: "✅ 已绑定 Antigravity 飞书同步！接下来你的 Antigravity 桌面会话会自动同步到飞书。",
                }),
              },
            })
            .catch(() => undefined);
        }
        finish(null, openId);
      },
    });

    process.once("SIGTERM", () => finish(new Error("Terminated while waiting for owner pairing")));
    process.once("SIGINT", () => finish(new Error("Interrupted while waiting for owner pairing")));

    console.log("[antigravity-feishu-sync] Waiting for first message from owner in Feishu to pair ownerOpenId...");
    void wsClient.start({ eventDispatcher: dispatcher }).catch((err: unknown) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

export async function runInstalledAntigravityBridgeDaemon(): Promise<void> {
  const paths = antigravityRuntimePaths();
  const config = await readAntigravityBridgeConfig(paths);
  let ownerOpenId = config.ownerOpenId;

  if (!ownerOpenId) {
    ownerOpenId = await waitForFirstOwnerMessage({
      appId: config.appId,
      appSecret: config.appSecret,
    });
    await saveAntigravityOwnerOpenId(paths, ownerOpenId);
    console.log(`[antigravity-feishu-sync] Paired ownerOpenId: ${ownerOpenId}`);
  }

  const userAuth = new FeishuUserAuth({
    store: new AntigravityFileCredentialStore(paths),
    appId: config.appId,
    appSecret: config.appSecret,
  });

  const notificationMode = await readNotificationMode(paths.applicationSupportDirectory);
  const running = await startAntigravityBridge({
    installationNonce: config.installNonce,
    ownerOpenId,
    botOpenId: config.botOpenId,
    credentials: { appId: config.appId, appSecret: config.appSecret },
    paths,
    notificationMode,
    userAuth,
    warn: (message) => console.error(`[antigravity-feishu-sync][warn] ${message}`),
    ...(config.defaultModel ? { defaultModel: config.defaultModel } : {}),
    ...(config.chatNamePrefix !== undefined ? { chatNamePrefix: config.chatNamePrefix } : {}),
  });
  console.log("[antigravity-feishu-sync] Bridge started and connected to Feishu.");

  await new Promise<void>((resolve, reject) => {
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      void running.close().then(resolve, reject);
    };
    process.once("SIGTERM", close);
    process.once("SIGINT", close);
  });
}

const entryPoint = process.argv[1];
const isDirectExecution =
  typeof entryPoint === "string" &&
  (entryPoint.endsWith("bridge.cjs") ||
    entryPoint.endsWith("antigravity-main.ts") ||
    (typeof import.meta?.url === "string" && pathToFileURL(entryPoint).href === import.meta.url));
if (isDirectExecution) {
  void runInstalledAntigravityBridgeDaemon().catch((error) => {
    console.error("[antigravity-feishu-sync] Fatal error:", error);
    process.exitCode = 1;
  });
}
