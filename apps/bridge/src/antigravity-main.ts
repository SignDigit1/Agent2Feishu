import { randomUUID } from "node:crypto";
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
import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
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
  findPreviousGroupConversations,
  readAntigravityBridgeConfig,
  rebindChainedConversationInStore,
  saveAntigravityOwnerOpenId,
} from "./antigravity-runtime.js";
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

  const notificationMode = options.notificationMode ?? "always";
  const sender = createOfficialDesktopOutboundSender(feishuClient, store, {
    ownerOpenId: options.ownerOpenId,
    shouldMentionOwner: () => shouldMentionOwner(notificationMode, options.readLockState),
    ...(hasUserAuth && userAuth
      ? {
          ensureChatMuted: (chatId: string) => userAuth.muteChat(chatId),
          sendDesktopRequestAsUser: (input: { chatId: string; text: string; uuid: string }) =>
            userAuth.sendTextMessage(input.chatId, markDesktopMirrorText(input.text), input.uuid),
          onMuteError: () => options.warn?.("Unable to mute the Feishu task chat; message delivery continues"),
        }
      : {}),
  });

  const inboundAdapter = new AntigravityInboundAdapter({
    client,
    ...(options.defaultModel ? { defaultModel: options.defaultModel } : {}),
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
      await channel?.close().catch(() => undefined);
      store.close();
    },
  });

const EXPLICIT_CONTINUE_PREFIX = /^(?:\/续|\/continue)(?:\s+|$)/u;
const MAX_PENDING_IDLE_CONTINUATIONS = 100;

function parseExplicitContinueCommand(text: string): string | null {
  const trimmed = text.trim();
  const match = trimmed.match(EXPLICIT_CONTINUE_PREFIX);
  if (!match) return null;
  return trimmed.slice(match[0].length).trim();
}

function buildIdleContinuationCard(input: {
  requestId: string;
  previewText: string;
  status?: "pending" | "started" | "cancelled";
}): Record<string, unknown> {
  const status = input.status ?? "pending";
  const preview = input.previewText.trim().slice(0, 240);
  const header =
    status === "started"
      ? { template: "green", title: { tag: "plain_text", content: "已创建接续会话并开始执行" } }
      : status === "cancelled"
        ? { template: "grey", title: { tag: "plain_text", content: "已取消新建接续会话" } }
        : { template: "blue", title: { tag: "plain_text", content: "桌面会话已空闲" } };

  const bodyLines =
    status === "started"
      ? `已带上下文在 Antigravity 桌面端新建接续会话，正在处理：\n> ${preview}`
      : status === "cancelled"
        ? `已取消本次续接：\n> ${preview}`
        : `当前 Antigravity 桌面会话已空闲，默认不自动新建会话（避免侧边栏裂变）。\n\n待执行指令：\n> ${preview}`;

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: bodyLines,
    },
  ];

  if (status === "pending") {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "续接执行" },
              type: "primary",
              behaviors: [
                {
                  type: "callback",
                  value: { action: "antigravity-continue", requestId: input.requestId },
                },
              ],
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "取消" },
              type: "default",
              behaviors: [
                {
                  type: "callback",
                  value: { action: "antigravity-cancel", requestId: input.requestId },
                },
              ],
            },
          ],
        },
      ],
    });
  }

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header,
    body: { elements },
  };
}

async function sendIdleContinuationCard(
  client: Pick<Client, "im">,
  chatId: string,
  replyToMessageId: string,
  requestId: string,
  previewText: string,
): Promise<void> {
  const content = JSON.stringify(buildIdleContinuationCard({ requestId, previewText, status: "pending" }));
  await client.im.v1.message
    .reply({
      path: { message_id: replyToMessageId },
      data: {
        msg_type: "interactive",
        content,
      },
    })
    .catch(async () => {
      await client.im.v1.message
        .create({
          params: { receive_id_type: "chat_id" },
          data: {
            receive_id: chatId,
            msg_type: "interactive",
            content,
          },
        })
        .catch(() => undefined);
    });
}

function idlePendingIntentKey(requestId: string): string {
  return `antigravity-idle-pending:${requestId}`;
}

interface FeishuCardActionResponse {
  toast?: {
    type: "info" | "success" | "warning" | "error";
    content: string;
  };
  card?: {
    type: "raw";
    data: Record<string, unknown>;
  };
}

function buildIdleCardActionResponse(input: {
  requestId: string;
  previewText: string;
  status: "started" | "cancelled";
  toastType: "info" | "success";
  toastContent: string;
}): FeishuCardActionResponse {
  return {
    toast: {
      type: input.toastType,
      content: input.toastContent,
    },
    card: {
      type: "raw",
      data: buildIdleContinuationCard({
        requestId: input.requestId,
        previewText: input.previewText,
        status: input.status,
      }),
    },
  };
}

  channel = (options.createChannel ?? ((input) => new FeishuChannelAdapter(input)))({
    appId: options.credentials.appId,
    appSecret: options.credentials.appSecret,
    ownerOpenId: options.ownerOpenId,
    botOpenId: options.botOpenId,
    mappingLookup: store,
    handlers: {
      message: async (message) => {
        if (isDesktopMirrorText(message.text)) return;
        const active = store.findActiveThreadByChatId(message.chatId);
        if (active === null) return;
        if (store.findProjectPolicy(active.projectKey) === null) {
          store.saveProjectPolicy({ projectKey: active.projectKey, accessMode: "workspace-write" });
        }
        const threadState = await inboundAdapter.readThread(active.threadId);
        if (threadState.thread.status.type !== "active") {
          const explicitPrompt = parseExplicitContinueCommand(message.text);
          if (explicitPrompt !== null && explicitPrompt.length > 0) {
            await inboundRunner.onMessage({ ...message, text: explicitPrompt });
            return;
          }
          const requestId = randomUUID().slice(0, 12);
          store.recordOutboundIntent({
            idempotencyKey: idlePendingIntentKey(requestId),
            kind: "antigravity-idle-pending",
            payload: message,
          });
          await sendIdleContinuationCard(feishuClient, message.chatId, message.messageId, requestId, message.text);
          return;
        }
        await inboundRunner.onMessage(message);
      },
      cardAction: async (cardAction) => {
        if (cardAction.operatorOpenId !== options.ownerOpenId) return;
        const value = cardAction.action as { action?: unknown; requestId?: unknown } | null;
        if (!value || typeof value.requestId !== "string") return;
        if (value.action !== "antigravity-continue" && value.action !== "antigravity-cancel") return;

        const key = idlePendingIntentKey(value.requestId);
        const intent = store.findOutboundIntent(key);
        if (!intent || intent.state !== "pending") {
          return buildIdleCardActionResponse({
            requestId: value.requestId,
            previewText: "该请求已处理或已过期，请重新发消息",
            status: "cancelled",
            toastType: "info",
            toastContent: "该请求已处理或已过期",
          });
        }
        const pending = intent.payload as InboundFeishuMessage;
        store.completeOutboundIntent(key, { decision: value.action });

        if (value.action === "antigravity-cancel") {
          return buildIdleCardActionResponse({
            requestId: value.requestId,
            previewText: pending.text,
            status: "cancelled",
            toastType: "info",
            toastContent: "已取消",
          });
        }

        // Kick off chained desktop conversation asynchronously so Feishu receives
        // the synchronous card replacement + toast well within the 3s callback SLA.
        void inboundRunner.onMessage(pending).catch((error) => {
          options.warn?.(`Idle card continuation failed: ${error instanceof Error ? error.message : String(error)}`);
        });

        return buildIdleCardActionResponse({
          requestId: value.requestId,
          previewText: pending.text,
          status: "started",
          toastType: "success",
          toastContent: "正在新建接续会话…",
        });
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
