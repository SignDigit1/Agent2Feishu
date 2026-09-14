import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

import { CodexAppServer } from "@codex-feishu/codex/app-server";
import { probeCompatibility } from "@codex-feishu/codex/compatibility";
import { SyncStore } from "@codex-feishu/core/store";
import { FeishuGroups, createOfficialFeishuGroupApi } from "@codex-feishu/feishu/groups";
import { FeishuChannelAdapter } from "@codex-feishu/feishu/channel";
import { renderApprovalTerminalCard, type ApprovalTerminalStatus } from "@codex-feishu/feishu/cards/approval-card";
import {
  cleanupAbandonedAttachments,
  cleanupAttachments,
  createOfficialAttachmentResourceFetcher,
  downloadAttachments,
  preflightAttachments,
} from "@codex-feishu/feishu/media";
import { Client, type Logger } from "@larksuiteoapi/node-sdk";

import {
  createOfficialApprovalCardMessageSender,
  createOfficialApprovalActionTokenUpdater,
  createOfficialApprovalCardUpdater,
  createOfficialInteractiveMessageUpdater,
  createOfficialDesktopOutboundSender,
  createOfficialMessageExistenceChecker,
  createOfficialTaskSettingsPinner,
  isDesktopMirrorText,
  markDesktopMirrorText,
} from "./feishu-outbound.js";
import { ApprovalManager } from "./approvals.js";
import { InboundRunner } from "./inbound-runner.js";
import { createHookIpcServer, type HookIpcServer } from "./ipc/server.js";
import {
  DesktopOutboundOrchestrator,
  processStageForItem,
  type DesktopOutboundOrchestratorOptions,
  type DesktopThread,
  type DesktopThreadReader,
  type DesktopTurn,
} from "./orchestrator.js";
import { bridgeRuntimePaths, type BridgeRuntimePaths } from "./runtime-paths.js";
import { startDailyDatabaseMaintenance } from "./diagnostics.js";
import { CredentialManager, KeychainHelperClient, type CredentialStore } from "./credentials.js";
import { FeishuUserAuth } from "./feishu-user-auth.js";
import { CodexProjectNameResolver, type ProjectNameResolver } from "./codex-project-names.js";
import {
  FeishuHistoryPoller,
  createOfficialFeishuHistoryApi,
  createOfficialFeishuQuotedMessageResolver,
} from "./feishu-history-poller.js";
import {
  CodexDesktopIpcDelivery,
  type DesktopIpcDeliveryRequest,
  type DesktopIpcDeliveryResult,
  type DesktopIpcInterruptResult,
} from "./codex-desktop-ipc.js";
import {
  CodexDesktopApprovalIpc,
  CodexDesktopApprovalResponder,
  CodexDesktopApprovalWatcher,
  type DesktopApprovalIpc,
} from "./codex-desktop-approvals.js";
import { ManualGroupBootstrap } from "./manual-group-bootstrap.js";
import { TaskSettingsManager } from "./task-settings.js";
import {
  readNotificationMode,
  shouldMentionOwner,
  type NotificationMode,
} from "./notification-policy.js";

const ignoreSdkLog = (): void => undefined;
const SILENT_SDK_LOGGER: Logger = Object.freeze({
  error: ignoreSdkLog,
  warn: ignoreSdkLog,
  info: ignoreSdkLog,
  debug: ignoreSdkLog,
  trace: ignoreSdkLog,
});

export interface StartBridgeOptions extends DesktopOutboundOrchestratorOptions {
  installationNonce: string;
  runDirectory: string;
  onClose?(): Promise<void> | void;
}

export interface RunningBridge {
  orchestrator: DesktopOutboundOrchestrator;
  inboundRunner?: InboundRunner;
  close(): Promise<void>;
}

/** Starts the authenticated hook endpoint and shuts down its timer/socket in a defined order. */
export async function startBridge(options: StartBridgeOptions): Promise<RunningBridge> {
  const orchestrator = new DesktopOutboundOrchestrator(options);
  const ipc = await createHookIpcServer({
    runDirectory: options.runDirectory,
    installationNonce: options.installationNonce,
    syncStore: options.store as SyncStore,
    onHook: (event) => orchestrator.onHook(event),
  });
  orchestrator.start();

  let closing: Promise<void> | undefined;
  return {
    orchestrator,
    close() {
      closing ??= (async () => {
        // Closing the listener first prevents newly accepted hooks from racing
        // shutdown; Hook IPC then drains accepted handlers before dependencies.
        const failures: unknown[] = [];
        for (const phase of [
          () => closeIpc(ipc),
          () => orchestrator.close(),
          () => options.onClose?.(),
        ]) {
          const [result] = await Promise.allSettled([Promise.resolve().then(phase)]);
          if (result?.status === "rejected") failures.push(result.reason);
        }
        if (failures.length > 0) throw new AggregateError(failures, "Bridge close failed");
      })();
      return closing;
    },
  };
}

async function closeIpc(ipc: HookIpcServer): Promise<void> {
  await ipc.close();
}

export interface ProductionBridgeOptions {
  installationNonce: string;
  ownerOpenId: string;
  botOpenId: string;
  credentials: { appId: string; appSecret: string };
  notificationMode?: NotificationMode;
  readLockState?(): Promise<boolean>;
  userAuth?: Pick<FeishuUserAuth, "muteChat" | "sendTextMessage"> &
    Partial<Pick<FeishuUserAuth, "updateChatDescription">>;
  paths?: BridgeRuntimePaths;
  createClient?(credentials: { appId: string; appSecret: string }): Pick<Client, "im" | "cardkit" | "request">;
  startAppServer?(): Promise<CodexAppServer>;
  createApprovalConnectionId?(): string;
  /** Raw id of one explicitly known disconnected App Server generation. */
  recoverApprovalConnectionId?: string;
  probeCompatibility?(appServer: CodexAppServer): Promise<{ mode: "full" | "outbound-only" }>;
  warn?(message: string): void;
  createChannel?(input: ConstructorParameters<typeof FeishuChannelAdapter>[0]): Pick<FeishuChannelAdapter, "connect" | "close">;
  createHistoryPoller?(input: ConstructorParameters<typeof FeishuHistoryPoller>[0]): Pick<FeishuHistoryPoller, "start" | "close">;
  uiDelivery?: {
    send(input: DesktopIpcDeliveryRequest): Promise<DesktopIpcDeliveryResult>;
    interrupt?(threadId: string, expectedTurnId: string): Promise<DesktopIpcInterruptResult>;
  };
  desktopApprovalIpc?: DesktopApprovalIpc;
  desktopApprovalPollIntervalMs?: number;
  projectNames?: ProjectNameResolver;
  startBridge?(options: StartBridgeOptions): Promise<RunningBridge>;
}

export interface InstalledBridgeOptions {
  paths?: BridgeRuntimePaths;
  credentialStore?: CredentialStore;
  startProductionBridge?: typeof startProductionBridge;
  codexCommand?: string;
}

/** Loads only the non-secret bot id from disk; all credentials remain in Keychain. */
export async function startInstalledBridge(options: InstalledBridgeOptions = {}): Promise<RunningBridge> {
  const paths = options.paths ?? bridgeRuntimePaths();
  const moduleDirectory = path.dirname(path.resolve(process.argv[1] ?? "."));
  const keychainExecutable = path.resolve(moduleDirectory, "../bin/codex-feishu-keychain");
  const credentialStore = options.credentialStore ?? new KeychainHelperClient(keychainExecutable);
  const credentials = await new CredentialManager(credentialStore).readActive();
  const config = JSON.parse(await readFile(path.join(paths.applicationSupportDirectory, "config.json"), "utf8")) as { botOpenId?: unknown };
  if (typeof config.botOpenId !== "string" || config.botOpenId.trim() === "") throw new Error("Missing configured bot Open ID");
  const bundledCodex = "/Applications/ChatGPT.app/Contents/Resources/codex";
  const codexCommand = options.codexCommand ?? process.env.CODEX_FEISHU_CODEX_COMMAND ?? (existsSync(bundledCodex) ? bundledCodex : "codex");
  const notificationMode = await readNotificationMode(paths.applicationSupportDirectory);
  return (options.startProductionBridge ?? startProductionBridge)({
    installationNonce: credentials.installNonce,
    ownerOpenId: credentials.ownerOpenId,
    botOpenId: config.botOpenId,
    credentials: { appId: credentials.appId, appSecret: credentials.appSecret },
    notificationMode,
    userAuth: new FeishuUserAuth({
      store: credentialStore,
      appId: credentials.appId,
      appSecret: credentials.appSecret,
    }),
    paths,
    startAppServer: () => CodexAppServer.start({ command: codexCommand }),
  });
}

/** Runs until launchd requests termination, then drains the bridge once. */
export async function runInstalledBridgeDaemon(options: InstalledBridgeOptions = {}): Promise<void> {
  const running = await startInstalledBridge(options);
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

function approvalTerminalStatus(decision: unknown): ApprovalTerminalStatus | null {
  if (decision === "allow-once" || decision === "allow-session" || decision === "always-allow" || decision === "always-allow-exact") return "allowed";
  if (decision === "deny") return "denied";
  if (decision === "cancel") return "cancelled";
  return null;
}

async function replaceApprovedCardFromActionToken(
  token: string | undefined,
  decision: unknown,
  update: (input: { token: string; card: ReturnType<typeof renderApprovalTerminalCard> }) => Promise<void>,
  warn?: (message: string) => void,
): Promise<void> {
  const status = approvalTerminalStatus(decision);
  if (token === undefined || status === null) return;
  try {
    await update({ token, card: renderApprovalTerminalCard({ status }) });
  } catch {
    // The CardKit entity updater remains the durable retry path. The action
    // token is short-lived and must never make a successful approval fail.
    warn?.("Unable to replace the interacted Feishu approval card; CardKit fallback will retry");
  }
}

async function replaceStaleApprovalCardFromActionToken(
  token: string | undefined,
  update: (input: { token: string; card: ReturnType<typeof renderApprovalTerminalCard> }) => Promise<void>,
  warn?: (message: string) => void,
): Promise<void> {
  if (token === undefined) return;
  try {
    await update({ token, card: renderApprovalTerminalCard({ status: "resolved" }) });
  } catch {
    warn?.("Unable to mark the stale Feishu approval card as ended");
  }
}

/**
 * Production composition for components available through Task 9. Credentials
 * stay injected so later Keychain wiring remains outside this task.
 */
export async function startProductionBridge(options: ProductionBridgeOptions): Promise<RunningBridge> {
  const paths = options.paths ?? bridgeRuntimePaths();
  await mkdir(paths.applicationSupportDirectory, { recursive: true, mode: 0o700 });
  const store = SyncStore.open(paths.databasePath);
  const databaseMaintenance = startDailyDatabaseMaintenance({
    store,
    backupDirectory: path.join(paths.applicationSupportDirectory, "backups"),
    onError: () => options.warn?.("Database backup maintenance failed"),
  });
  let appServer: CodexAppServer | undefined;
  let unsubscribe: (() => void) | undefined;
  let channel: Pick<FeishuChannelAdapter, "connect" | "close"> | undefined;
  let historyPoller: Pick<FeishuHistoryPoller, "start" | "close"> | undefined;
  let running: RunningBridge | undefined;
  let acceptingNotifications = true;
  let approvalManager: ApprovalManager | undefined;
  let desktopApprovalWatcher: CodexDesktopApprovalWatcher | undefined;
  const desktopApprovalManagers = new Map<string, { manager: ApprovalManager; responder: CodexDesktopApprovalResponder }>();
  let taskSettings: TaskSettingsManager | undefined;
  const notificationHandlers = new Set<Promise<void>>();
  const notificationFailures: unknown[] = [];
  let cleanup: Promise<void> | undefined;
  const closeDependencies = async (): Promise<void> => {
    cleanup ??= (async () => {
      const failures: unknown[] = [];
      const collect = async (operation: () => unknown | Promise<unknown>) => {
        const [result] = await Promise.allSettled([Promise.resolve().then(operation)]);
        if (result?.status === "rejected") failures.push(result.reason);
      };
      // Keep App Server/Store teardown deterministic even if the official
      // WebSocket close reports an error after it has stopped acceptance.
      await collect(() => historyPoller?.close());
      await collect(() => desktopApprovalWatcher?.close());
      await collect(() => channel?.close());
      acceptingNotifications = false;
      await collect(() => unsubscribe?.());
      await Promise.allSettled([...notificationHandlers]);
      await collect(() => taskSettings?.close());
      for (const desktop of desktopApprovalManagers.values()) await collect(() => desktop.manager.close());
      await collect(() => approvalManager?.close());
      failures.push(...notificationFailures);
      databaseMaintenance.close();
      await collect(() => appServer?.stop());
      await collect(() => store.close());
      if (failures.length > 0) throw new AggregateError(failures, "Production dependency close failed");
    })();
    return cleanup;
  };
  try {
    await databaseMaintenance.initial;
    appServer = await (options.startAppServer ?? (() => CodexAppServer.start()))();
    // JSON-RPC request ids are only unique within this App Server connection.
    const approvalConnectionId = (options.createApprovalConnectionId ?? randomUUID)();
    const compatibility = await (options.probeCompatibility ?? ((server) => probeCompatibility({ appServer: server })))(appServer);
    const projectNames = options.projectNames ?? new CodexProjectNameResolver(
      path.join(homedir(), ".codex", ".codex-global-state.json"),
    );
    await projectNames.refresh();
    const reader: DesktopThreadReader | null =
      compatibility.mode === "full"
        ? {
            readThread: async (threadId, includeTurns = false) => {
              const response = await appServer!.readThread(threadId, includeTurns);
              return { thread: desktopThread(response.thread, projectNames.nameForThread(response.thread.id)) };
            },
            listThreads: async (input) => {
              const response = await appServer!.listThreads({
                archived: input.archived,
                cursor: input.cursor,
                limit: input.limit,
                sortKey: input.sortKey,
                sortDirection: input.sortDirection,
                sourceKinds: ["vscode"],
                useStateDbOnly: true,
              });
              return {
                data: response.data.map((thread) => desktopThread(thread, projectNames.nameForThread(thread.id))),
                nextCursor: response.nextCursor,
              };
            },
          }
        : null;
    const client = (options.createClient ?? ((credentials) => new Client({ ...credentials, logger: SILENT_SDK_LOGGER })))(options.credentials);
    const attachmentRoot = path.join(paths.applicationSupportDirectory, "attachments");
    const fetchAttachment = createOfficialAttachmentResourceFetcher(client);
    await cleanupAbandonedAttachments(attachmentRoot);
    const media = {
      preflightAttachments,
      downloadAttachments: (message: Parameters<typeof downloadAttachments>[0], turnId: string) =>
        downloadAttachments(message, { tempRoot: attachmentRoot, turnId, fetchResource: fetchAttachment }),
      cleanupAttachments: (turnId: string) => cleanupAttachments(turnId, attachmentRoot),
    };
    const groups = new FeishuGroups({
      store,
      api: createOfficialFeishuGroupApi(client, { botOpenId: options.botOpenId }),
      ownerOpenId: options.ownerOpenId,
      updateChatDescriptionAsUser: options.userAuth?.updateChatDescription === undefined
        ? undefined
        : (chatId, description) => options.userAuth!.updateChatDescription!(chatId, description),
      projectDescriptionApiIntervalMs: 300,
      warn: options.warn,
    });
    const sendApprovalCardMessage = createOfficialApprovalCardMessageSender(client);
    const updateApprovalCardByActionToken = createOfficialApprovalActionTokenUpdater(client);
    const sendApprovalRequestCard: typeof sendApprovalCardMessage = async (input) => {
      let mentionOpenId: string | undefined;
      try {
        if (input.mentionOpenId !== undefined && await shouldMentionOwner(options.notificationMode ?? "smart", options.readLockState)) {
          mentionOpenId = input.mentionOpenId;
        }
      } catch {
        // Match final-reply behavior: a lock-state failure must not block the approval card.
      }
      return sendApprovalCardMessage({ ...input, mentionOpenId });
    };
    const sendApprovalCard = async (input: Parameters<typeof sendApprovalCardMessage>[0]): Promise<void> => {
      await sendApprovalCardMessage(input);
    };
    const updateApprovalCard = createOfficialApprovalCardUpdater(client);
    const updateTaskSettingsCard = createOfficialInteractiveMessageUpdater(client);
    taskSettings = new TaskSettingsManager({
      store,
      codex: appServer,
      sendPersistentCard: createOfficialApprovalCardMessageSender(client),
      messageExists: createOfficialMessageExistenceChecker(client),
      pinCard: createOfficialTaskSettingsPinner(client),
      updateCard: updateTaskSettingsCard,
      warn: options.warn,
    });
    await taskSettings.start();
    const sender = createOfficialDesktopOutboundSender(client, store, {
      ownerOpenId: options.ownerOpenId,
      shouldMentionOwner: () => shouldMentionOwner(options.notificationMode ?? "smart", options.readLockState),
      ensureChatMuted: options.userAuth === undefined ? undefined : (chatId) => options.userAuth!.muteChat(chatId),
      sendDesktopRequestAsUser: options.userAuth === undefined ? undefined : (input) =>
        options.userAuth!.sendTextMessage(input.chatId, markDesktopMirrorText(input.text), input.uuid),
      onMuteError: () => options.warn?.("Unable to mute the Feishu task chat; message delivery continues"),
    }, {
      ensureTaskSettings: (chatId) => taskSettings!.ensureForReply({ chatId }),
    });
    const resolveQuotedMessage = createOfficialFeishuQuotedMessageResolver(client);
    // Acquire/start the process-singleton Hook IPC first. Inbound recovery
    // below then has the same lifetime boundary as the owning bridge process.
    running = await (options.startBridge ?? startBridge)({
      store,
      threadReader: reader,
      compatibility,
      groups,
      sender,
      refreshProjectNames: () => projectNames.refresh(),
      installationNonce: options.installationNonce,
      runDirectory: paths.runDirectory,
      warn: options.warn,
      onClose: closeDependencies,
    });
    const uiDelivery = options.uiDelivery ?? new CodexDesktopIpcDelivery();
    const inboundRunner = new InboundRunner({
      store, codex: appServer, compatibility, sender, media, recoveryAuthority: true,
      uiDelivery,
      onUiTurnBound: (input) => running!.orchestrator.scheduleUiProcessing(input),
      notice: (notice) => options.warn?.(`Feishu inbound ${notice.reason}`),
    });
    await inboundRunner.recoverQueuedInputs();
    const manualGroupBootstrap = new ManualGroupBootstrap({
      store,
      codex: appServer,
      inbound: inboundRunner,
      sendCard: sendApprovalCard,
      projectNames,
    });
    approvalManager = new ApprovalManager({
      store,
      ownerOpenId: options.ownerOpenId,
      codex: appServer,
      sendCard: sendApprovalRequestCard,
      updateCard: updateApprovalCard,
      approvalConnectionId,
      recoverApprovalConnectionId: options.recoverApprovalConnectionId,
    });
    await approvalManager.reconcileApprovalCards();
    const desktopApprovalIpc = options.desktopApprovalIpc ?? new CodexDesktopApprovalIpc();
    const desktopApprovalManagerFor = (ownerClientId: string) => {
      const existing = desktopApprovalManagers.get(ownerClientId);
      if (existing !== undefined) return existing;
      const responder = new CodexDesktopApprovalResponder({ ownerClientId, ipc: desktopApprovalIpc });
      const created = {
        responder,
        manager: new ApprovalManager({
          store,
          ownerOpenId: options.ownerOpenId,
          codex: responder,
          sendCard: sendApprovalRequestCard,
          updateCard: updateApprovalCard,
          approvalConnectionId: `desktop-${approvalConnectionId}-${desktopApprovalManagers.size}`,
        }),
      };
      desktopApprovalManagers.set(ownerClientId, created);
      return created;
    };
    desktopApprovalWatcher = new CodexDesktopApprovalWatcher({
      // Owner discovery is the content-free filter: only tasks currently held
      // by a desktop client proceed to snapshot loading. Do not exclude a task
      // because of mapping recency or rollout size; either can hide the exact
      // task that is waiting for approval.
      listMappings: () => store.listActiveThreadChatMappings(),
      ipc: desktopApprovalIpc,
      intervalMs: options.desktopApprovalPollIntervalMs,
      warn: options.warn ?? ((message) => process.stderr.write(`${message}\n`)),
      onRequest: async (ownerClientId, request) => {
        const desktop = desktopApprovalManagerFor(ownerClientId);
        desktop.responder.register(request);
        await desktop.manager.onNotification(request);
      },
      onResolved: async (ownerClientId, requestId) => {
        const desktop = desktopApprovalManagers.get(ownerClientId);
        if (desktop === undefined) return;
        await desktop.manager.onNotification({ method: "serverRequest/resolved", params: { requestId } });
        desktop.responder.resolve(requestId);
      },
    });
    const handleInboundMessage = async (message: Parameters<InboundRunner["onMessage"]>[0]): Promise<void> => {
      // Desktop prompts mirrored with the owner's user token are echoed back
      // by both Feishu transports. The pre-send marker closes the response
      // race; the persisted remote message ID remains the durable fallback.
      if (isDesktopMirrorText(message.text) || store.isDesktopMirrorMessage(message.messageId)) return;
      // The exact mobile control must not create a Codex turn. WebSocket and
      // history fallback deliberately share this single admission target.
      const mapping = store.findActiveThreadByChatId(message.chatId);
      if (mapping === null) {
        if (compatibility.mode === "full") await manualGroupBootstrap.onMessage(message);
        return;
      }
      if (mapping !== null && store.findProjectPolicy(mapping.projectKey) === null) {
        store.saveProjectPolicy({ projectKey: mapping.projectKey, accessMode: "workspace-write" });
      }
      if (message.text.trim() === "权限") {
        if (mapping !== null) await approvalManager!.sendProjectModeCard({ operatorOpenId: message.senderOpenId, chatId: message.chatId, threadId: mapping.threadId });
        return;
      }
      await inboundRunner.onMessage(message);
    };
    unsubscribe = appServer.onNotification((notification) => {
      if (!acceptingNotifications) return;
      const handling = Promise.resolve().then(async () => {
        await running!.orchestrator.onNotification(notification);
        await inboundRunner.onNotification(notification);
        await approvalManager!.onNotification(notification);
        if (notification.method === "thread/settings/updated") {
          taskSettings!.onSettingsUpdated({
            threadId: notification.params.threadId,
            model: notification.params.threadSettings.model,
            reasoningEffort: notification.params.threadSettings.effort,
            serviceTier: notification.params.threadSettings.serviceTier,
          });
        }
      });
      notificationHandlers.add(handling);
      void handling.then(
        () => { notificationHandlers.delete(handling); },
        (error: unknown) => {
          notificationHandlers.delete(handling);
          notificationFailures.push(error);
          options.warn?.("Feishu inbound notification handling failed");
        },
      ).catch(() => undefined);
    });
    channel = (options.createChannel ?? ((input) => new FeishuChannelAdapter(input)))({
      appId: options.credentials.appId,
      appSecret: options.credentials.appSecret,
      ownerOpenId: options.ownerOpenId,
      botOpenId: options.botOpenId,
      mappingLookup: store,
      resolveQuotedMessage,
      handlers: {
        message: handleInboundMessage,
        cardAction: async (action) => {
          const value = action.action as {
            action?: unknown;
            turnId?: unknown;
            threadId?: unknown;
            requestRef?: unknown;
            projectRef?: unknown;
            model?: unknown;
            option?: unknown;
            effort?: unknown;
            serviceTier?: unknown;
            processDisplayMode?: unknown;
            decision?: unknown;
          };
          if (value?.action === "manual-task-create") {
            if (typeof value.requestRef !== "string" || typeof value.projectRef !== "string") return;
            await manualGroupBootstrap.onCardAction({ chatId: action.chatId, requestRef: value.requestRef, projectRef: value.projectRef });
            return;
          }
          if (value?.action === "task-settings-open") {
            await taskSettings!.open({ chatId: action.chatId, eventId: action.eventId });
            return;
          }
          if (value?.action === "task-model-preview") {
            if (typeof value.option !== "string") return;
            await taskSettings!.previewModel({ chatId: action.chatId, messageId: action.messageId, model: value.option });
            return;
          }
          if (value?.action === "task-settings-save") {
            if (typeof value.model !== "string") return;
            if (value.processDisplayMode !== "off" && value.processDisplayMode !== "compact" && value.processDisplayMode !== "detailed") return;
            await taskSettings!.save({
              chatId: action.chatId,
              messageId: action.messageId,
              model: value.model,
              effort: typeof value.effort === "string" ? value.effort : null,
              serviceTier: typeof value.serviceTier === "string" ? value.serviceTier : null,
              processDisplayMode: value.processDisplayMode,
            });
            return;
          }
          // Stop and approval cards have disjoint verbs. Never reinterpret an
          // approval payload as a stop control (or vice versa).
          if (value?.action === "project-mode-open") {
            if (typeof value.threadId !== "string") return;
            await approvalManager!.sendProjectModeCard({ operatorOpenId: action.operatorOpenId, chatId: action.chatId, threadId: value.threadId });
            return;
          }
          if (value?.action === "approval" || value?.action === "project-mode-request" || value?.action === "project-mode-confirm") {
            if (value.action === "approval") {
              for (const desktop of desktopApprovalManagers.values()) {
                const result = await desktop.manager.onCardAction({ operatorOpenId: action.operatorOpenId, chatId: action.chatId, action: action.action });
                if (result.accepted) {
                  await replaceApprovedCardFromActionToken(action.updateToken, value.decision, updateApprovalCardByActionToken, options.warn);
                  return;
                }
              }
            }
            const result = await approvalManager!.onCardAction({ operatorOpenId: action.operatorOpenId, chatId: action.chatId, action: action.action });
            if (result.accepted && value.action === "approval") {
              await replaceApprovedCardFromActionToken(action.updateToken, value.decision, updateApprovalCardByActionToken, options.warn);
            } else if (value.action === "approval") {
              // A card can outlive the bridge generation or the underlying
              // desktop request. Never leave a valid owner click looking like
              // a dead button; make the stale card visibly non-actionable.
              await replaceStaleApprovalCardFromActionToken(action.updateToken, updateApprovalCardByActionToken, options.warn);
            }
            return;
          }
          if (value?.action !== "stop" || typeof value.turnId !== "string") return;
          const mapping = store.findActiveThreadByChatId(action.chatId);
          if (mapping === null) return;
          const stopped = await inboundRunner.stop(mapping.threadId, value.turnId);
          if (!stopped.interrupted && stopped.reason === "not_bridge_owned") {
            const desktopStop = await uiDelivery.interrupt?.(mapping.threadId, value.turnId);
            if (desktopStop?.status === "interrupted") {
              await running!.orchestrator.onNotification({
                method: "turn/completed",
                params: {
                  threadId: mapping.threadId,
                  turn: { id: desktopStop.turnId, status: "interrupted", error: null },
                },
              });
            }
          }
        },
        botLeave: async (event) => { await groups.freezeChatMapping(event.chatId); },
      },
    });
    if (compatibility.mode === "full") await desktopApprovalWatcher.start();
    const historyApi = createOfficialFeishuHistoryApi(client);
    historyPoller = (options.createHistoryPoller ?? ((input) => new FeishuHistoryPoller(input)))({
      ownerOpenId: options.ownerOpenId,
      botOpenId: options.botOpenId,
      mappingLookup: store,
      listActiveChatIds: () => store.listActiveChatIds(),
      listMessages: (input) => historyApi.listMessages(input),
      resolveQuotedMessage,
      onMessage: handleInboundMessage,
      warn: options.warn,
    });
    await channel.connect();
    await historyPoller.start();
    return {
      ...running,
      inboundRunner,
      close: async () => {
        // Let Hook IPC/orchestrator finish their ordered close before the
        // fallback dependency cleanup; the latter still runs after failure.
        const primary = await Promise.allSettled([running!.close()]);
        const fallback = await Promise.allSettled([closeDependencies()]);
        const failures = [...primary, ...fallback].flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (failures.length > 0) throw new AggregateError(failures, "Production bridge close failed");
      },
    };
  } catch (error) {
    const failures: unknown[] = [error];
    if (running !== undefined) {
      const [result] = await Promise.allSettled([running.close()]);
      if (result?.status === "rejected") failures.push(result.reason);
    }
    const [fallback] = await Promise.allSettled([closeDependencies()]);
    if (fallback?.status === "rejected") failures.push(fallback.reason);
    if (failures.length === 1) throw error;
    throw new AggregateError(failures, "Production bridge startup failed");
  }
}

type CodexThread = Awaited<ReturnType<CodexAppServer["readThread"]>>["thread"];

function desktopThread(thread: CodexThread, projectName: string | null = null): DesktopThread {
  return {
    id: thread.id,
    cwd: thread.cwd,
    projectName,
    name: thread.name,
    preview: thread.preview,
    source: thread.source === "vscode" ? "vscode" : "unknown",
    gitInfo: thread.gitInfo === null
      ? null
      : { sha: thread.gitInfo.sha, branch: thread.gitInfo.branch, originUrl: thread.gitInfo.originUrl },
    updatedAt: thread.updatedAt,
    path: thread.path,
    turns: thread.turns.map((turn) => ({
      id: turn.id,
      status: turn.status,
      error: turn.error,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      items: turn.items.reduce<DesktopTurn["items"]>((items, item) => {
        if (item.type === "agentMessage") {
          items.push({ type: "agentMessage", text: item.text, phase: item.phase });
        } else if (item.type === "userMessage") {
          items.push({
            type: "userMessage",
            clientId: item.clientId,
            content: item.content.flatMap((content) =>
              content.type === "text" ? [{ type: "text" as const, text: content.text }] : [],
            ),
          });
        } else if (item.type === "reasoning") {
          items.push({ type: "reasoning", summary: item.summary });
        } else {
          const status = "status" in item && typeof item.status === "string" ? item.status : "completed";
          const label = processStageForItem(item, !/^(?:inProgress|running|pending)$/u.test(status));
          if (label !== null) items.push({ type: "processStage", label });
        }
        return items;
      }, []),
    })),
  };
}

if (typeof require !== "undefined" && require.main === module) {
  void runInstalledBridgeDaemon().catch(() => {
    process.stderr.write("Codex Feishu bridge unavailable; run setup or doctor.\n");
    process.exitCode = 1;
  });
}
