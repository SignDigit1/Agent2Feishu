import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

import { CodexAppServer } from "@codex-feishu/codex/app-server";
import { probeCompatibility } from "@codex-feishu/codex/compatibility";
import { SyncStore } from "@codex-feishu/core/store";
import { FeishuGroups, createOfficialFeishuGroupApi } from "@codex-feishu/feishu/groups";
import { FeishuChannelAdapter, prependQuotedFeishuMessage } from "@codex-feishu/feishu/channel";
import { feishuHttpInstance } from "@codex-feishu/feishu/network";
import { renderApprovalTerminalCard, type ApprovalTerminalStatus } from "@codex-feishu/feishu/cards/approval-card";
import { renderReplyCard } from "@codex-feishu/feishu/cards/reply-card";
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
import { FeishuInboundHealthMonitor } from "./feishu-inbound-health.js";
import { FeishuMessageInbox } from "./feishu-message-inbox.js";
import { CodexDesktopQueueDelivery } from "./codex-desktop-queue.js";
import { CodexDesktopControlDelivery } from "./codex-desktop-control.js";
import {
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
    usesThreadQueue?: boolean;
    send(input: DesktopIpcDeliveryRequest): Promise<DesktopIpcDeliveryResult>;
    interrupt?(threadId: string, expectedTurnId: string): Promise<DesktopIpcInterruptResult>;
  };
  wakeDesktopThread?(threadId: string): Promise<void>;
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

const BUNDLED_CODEX_COMMANDS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
] as const;

export function resolveInstalledCodexCommand(
  configuredCommand = process.env.CODEX_FEISHU_CODEX_COMMAND,
  pathExists: (candidate: string) => boolean = existsSync,
): string {
  if (configuredCommand !== undefined && configuredCommand.trim().length > 0) return configuredCommand;
  return BUNDLED_CODEX_COMMANDS.find(pathExists) ?? "codex";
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
  const codexCommand = options.codexCommand ?? resolveInstalledCodexCommand();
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
    startAppServer: () => {
      const socketPath = path.join(homedir(), ".codex", "app-server-control", "app-server-control.sock");
      return CodexAppServer.start({ command: codexCommand, experimentalApi: true,
        ...(existsSync(socketPath) ? { socketPath } : {}),
      });
    },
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
  let inboundHealth: FeishuInboundHealthMonitor | undefined;
  let messageInbox: FeishuMessageInbox | undefined;
  let channelWatchdog: ReturnType<typeof setInterval> | undefined;
  let channelRecovery: Promise<void> | undefined;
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
      acceptingNotifications = false;
      const collect = async (operation: () => unknown | Promise<unknown>) => {
        const [result] = await Promise.allSettled([Promise.resolve().then(operation)]);
        if (result?.status === "rejected") failures.push(result.reason);
      };
      if (channelWatchdog !== undefined) {
        clearInterval(channelWatchdog);
        channelWatchdog = undefined;
      }
      // Keep App Server/Store teardown deterministic even if the official
      // WebSocket close reports an error after it has stopped acceptance.
      await collect(() => historyPoller?.close());
      await collect(() => desktopApprovalWatcher?.close());
      await collect(() => channelRecovery);
      await collect(() => channel?.close());
      await collect(() => messageInbox?.close());
      await collect(() => inboundHealth?.close());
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
    const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
    inboundHealth = new FeishuInboundHealthMonitor({ runDirectory: paths.runDirectory, warn });
    await inboundHealth.start();
    appServer = await (options.startAppServer ?? (() => CodexAppServer.start({ experimentalApi: true })))();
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
              const response = await appServer!.readThread(threadId, false);
              if (includeTurns) {
                if ((response.thread as CodexThread & { historyMode?: string }).historyMode === "paginated") {
                  const turns: CodexThread["turns"] = [];
                  let cursor: string | null = null;
                  const since = Math.floor(Date.now() / 1_000) - 60 * 60;
                  const needsQueuedReply = (turn: CodexThread["turns"][number]): boolean => {
                    const clientIds = turn.items.flatMap(item => item.type === "userMessage" && item.clientId?.startsWith("feishu:") ? [item.clientId] : []);
                    if (clientIds.length === 0 && store.findOutboundIntent(`feishu-origin:${turn.id}`) === null) return false;
                    return [turn.id, ...clientIds].some(id => store.findReplyCardDeliveries(id).some(card =>
                      card.streamState === "processing" || card.streamState === "queued" || card.streamState === "waiting-result",
                    ));
                  };
                  do {
                    const page = await appServer!.listTurns({ threadId, cursor, limit: 20, sortDirection: "desc", itemsView: "summary" });
                    // Completion time, not start time, determines freshness.
                    // A known unfinished queue card is also read outside that
                    // window so a long-running/missed conclusion can close it.
                    turns.push(...page.data.filter(turn => (turn.completedAt ?? turn.startedAt ?? 0) >= since || needsQueuedReply(turn)));
                    cursor = page.nextCursor;
                    if (page.data.length > 0 && page.data.every(turn =>
                      (turn.completedAt ?? turn.startedAt ?? 0) < since && !needsQueuedReply(turn),
                    )) break;
                  } while (cursor !== null);
                  // Summary pages include only the first user message. Read
                  // item pages for recent turns to retain steering messages
                  // without retaining command outputs or full thread history.
                  for (const turn of turns) {
                    const users: typeof turn.items = [];
                    let itemCursor: string | null = null;
                    do {
                      const page = await appServer!.listItems({ threadId, turnId: turn.id, cursor: itemCursor, limit: 50, sortDirection: "asc" });
                      users.push(...page.data.flatMap(({ item }) => item.type === "userMessage" ? [item] : []));
                      itemCursor = page.nextCursor;
                    } while (itemCursor !== null);
                    turn.items = [...users, ...turn.items.filter((item) => item.type !== "userMessage")];
                  }
                  response.thread.turns = turns;
                } else {
                  response.thread.turns = (await appServer!.readThread(threadId, true)).thread.turns;
                }
              }
              return { thread: desktopThread(response.thread, projectNames.nameForThread(response.thread.id, response.thread.cwd)) };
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
                data: response.data.map((thread) => desktopThread(thread, projectNames.nameForThread(thread.id, thread.cwd))),
                nextCursor: response.nextCursor,
              };
            },
          }
        : null;
    const client = (options.createClient ?? ((credentials) => new Client({ ...credentials, httpInstance: feishuHttpInstance, logger: SILENT_SDK_LOGGER })))(options.credentials);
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
      projectNameForThread: (threadId, cwd) => projectNames.nameForThread(threadId, cwd),
      installationNonce: options.installationNonce,
      runDirectory: paths.runDirectory,
      warn: options.warn,
      onClose: closeDependencies,
    });
    const queueDelivery = new CodexDesktopQueueDelivery({
      codex: appServer,
      warn,
      wakeThread: options.wakeDesktopThread,
      onQueued: async (input) => {
        const mapping = store.findThreadChatMapping(input.threadId);
        if (mapping?.state !== "active") return;
        const sourceMessageId = input.clientUserMessageId.slice("feishu:".length);
        const queuedKey = `feishu-queued:${sourceMessageId}`;
        store.recordOutboundIntent({ idempotencyKey: queuedKey, kind: "feishu-queued-card", payload: { threadId: input.threadId } });
        const stream = await sender.createReplyStream({ threadId: input.threadId, chatId: mapping.chatId,
          turnId: input.clientUserMessageId, sourceMessageId,
          idempotencyKey: queuedKey, initialState: "queued",
        });
        await stream.append("");
        store.completeOutboundIntent(queuedKey);
      },
    });
    const reportControlResult = async (threadId: string, key: string, message: string): Promise<void> => {
      const mapping = store.findThreadChatMapping(threadId);
      if (mapping?.state !== "active") return;
      await sendApprovalCardMessage({ chatId: mapping.chatId, idempotencyKey: key,
        card: { schema: "2.0", config: { update_multi: true }, header: { template: "blue", title: { tag: "plain_text", content: "输入处理结果" } }, body: { elements: [{ tag: "markdown", content: message }] } },
      });
    };
    const uiDelivery = options.uiDelivery ?? new CodexDesktopControlDelivery({
      codex: appServer,
      queue: queueDelivery,
      inputMode: threadId => store.findThreadModelPreference(threadId)?.inputMode ?? "queue",
      warn,
      report: (input, message) => reportControlResult(input.threadId, `feishu-input-control:${input.clientUserMessageId}`, message),
    });
    let desktopInputNotBefore: number | undefined;
    if (uiDelivery.usesThreadQueue) {
      const cutover = store.recordOutboundIntent({ idempotencyKey: "desktop-queue-cutover:v1", kind: "desktop-queue-cutover", payload: {} });
      desktopInputNotBefore = cutover.createdAt;
      store.completeOutboundIntent(cutover.idempotencyKey);
    }
    const inboundRunner = new InboundRunner({
      store, codex: appServer, compatibility, sender, media, recoveryAuthority: true,
      uiDelivery,
      desktopInputNotBefore,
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
      // All mapped tasks stay live-followed. The IPC adapter separately bounds
      // only its expensive complete-history fallback to the most recently
      // observed mappings, preventing old tasks from delaying a new approval.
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
      if (message.parentMessageId !== undefined) {
        try {
          const quote = await resolveQuotedMessage(message.parentMessageId);
          if (quote !== null && quote.trim().length > 0) message = { ...message, text: prependQuotedFeishuMessage(message.text, quote) };
        } catch {
          // Quotation lookup must not swallow the accepted current input.
        }
      }
      // The exact mobile control must not create a Codex turn. WebSocket and
      // history fallback deliberately share this single admission target.
      const mapping = store.findActiveThreadByChatId(message.chatId);
      if (mapping === null) {
        if (compatibility.mode === "full") await manualGroupBootstrap.onMessage(message);
        return;
      }
      store.touchThreadObservation(mapping.threadId, message.createdAt);
      if (message.attachments.length > 0 && store.findThreadModelPreference(mapping.threadId)?.inputMode === "steer") {
        await reportControlResult(mapping.threadId, `feishu-input-control:feishu:${message.messageId}`, "直接引导暂不支持附件，本条未发送，也未自动排队。请在任务设置切换为“排队”后发送附件。");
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
    messageInbox = new FeishuMessageInbox({ store, deliver: handleInboundMessage, warn });
    messageInbox.start();
    const acceptInboundMessage = async (message: Parameters<InboundRunner["onMessage"]>[0]): Promise<void> => {
      if (isDesktopMirrorText(message.text) || store.isDesktopMirrorMessage(message.messageId)) return;
      // SQLite commit is the acknowledgement boundary, not Codex IPC/network
      // completion. Both Feishu transports share the same durable message ID.
      messageInbox!.accept(message);
      inboundHealth!.recordInboundMessage();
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
    const channelOptions: ConstructorParameters<typeof FeishuChannelAdapter>[0] = {
      appId: options.credentials.appId,
      appSecret: options.credentials.appSecret,
      ownerOpenId: options.ownerOpenId,
      botOpenId: options.botOpenId,
      mappingLookup: store,
      handlers: {
        connectionStatus: (status) => {
          if (status.type === "reconnecting") inboundHealth!.recordWebSocket("reconnecting");
          else if (status.type === "reconnected") inboundHealth!.recordWebSocket("connected");
          else {
            inboundHealth!.recordWebSocket("error");
            warn("Feishu WebSocket transport reported an error; history recovery remains active");
          }
        },
        message: acceptInboundMessage,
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
            inputMode?: unknown;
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
            if (value.inputMode !== undefined && value.inputMode !== "queue" && value.inputMode !== "steer") return;
            await taskSettings!.save({
              chatId: action.chatId,
              messageId: action.messageId,
              model: value.model,
              effort: typeof value.effort === "string" ? value.effort : null,
              serviceTier: typeof value.serviceTier === "string" ? value.serviceTier : null,
              processDisplayMode: value.processDisplayMode,
              ...(value.inputMode === undefined ? {} : { inputMode: value.inputMode }),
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
          const turnRef = createHash("sha256").update(value.turnId).digest("hex");
          store.appendAuditEvent({ kind: "feishu_stop_requested", threadId: mapping.threadId,
            details: { turnRef, interactionTokenProvided: action.updateToken !== undefined } });
          const stopped = await inboundRunner.stop(mapping.threadId, value.turnId);
          let interrupted = stopped.interrupted;
          if (!stopped.interrupted && stopped.reason === "not_bridge_owned") {
            const desktopStop = await uiDelivery.interrupt?.(mapping.threadId, value.turnId);
            if (desktopStop?.status === "interrupted") {
              interrupted = true;
              await running!.orchestrator.onNotification({
                method: "turn/completed",
                params: {
                  threadId: mapping.threadId,
                  turn: { id: desktopStop.turnId, status: "interrupted", error: null },
                },
              });
            }
          }
          const alreadyInterrupted = store.findOutboundIntent(`desktop-terminal:${mapping.threadId}:${value.turnId}:interrupted`)?.state === "completed";
          if (!interrupted && !alreadyInterrupted) {
            await reportControlResult(mapping.threadId, `feishu-stop-result:${action.eventId}`, "未能确认目标回合已停止：回合可能已结束、发生变更，或控制连接不可用。请查看当前任务；不会改为停止其他回合。");
          }
          if ((interrupted || alreadyInterrupted) && action.updateToken !== undefined) {
            // A button interaction has its own card commit. Commit the stopped
            // view with its interaction token, just as approval buttons do;
            // updating the CardKit entity alone does not complete that view.
            await updateApprovalCardByActionToken({
              token: action.updateToken,
              card: renderReplyCard({ state: "interrupted", body: "任务已中断。", footer: {}, streamingMode: false }),
            });
          }
          store.appendAuditEvent({ kind: "feishu_stop_finished", threadId: mapping.threadId,
            details: { turnRef, interrupted, alreadyInterrupted,
              interactionCardUpdated: (interrupted || alreadyInterrupted) && action.updateToken !== undefined } });
        },
        botLeave: async (event) => { await groups.freezeChatMapping(event.chatId); },
      },
    };
    const createFeishuChannel = (): Pick<FeishuChannelAdapter, "connect" | "close"> =>
      (options.createChannel ?? ((input) => new FeishuChannelAdapter(input)))(channelOptions);
    channel = createFeishuChannel();
    if (compatibility.mode === "full") await desktopApprovalWatcher.start();
    const historyApi = createOfficialFeishuHistoryApi(client);
    historyPoller = (options.createHistoryPoller ?? ((input) => new FeishuHistoryPoller(input)))({
      ownerOpenId: options.ownerOpenId,
      botOpenId: options.botOpenId,
      mappingLookup: store,
      listActiveChatIds: () => store.listActiveChatIds(),
      listChatActivity: () => store.listActiveChatActivity(),
      listMessages: (input) => historyApi.listMessages(input),
      onMessage: acceptInboundMessage,
      warn,
      onHealth: (update) => inboundHealth!.recordHistory(update),
    });
    await channel.connect();
    inboundHealth.recordWebSocket("connected");
    await historyPoller.start();
    let lastChannelRecoveryAt = 0;
    channelWatchdog = setInterval(() => {
      if (!acceptingNotifications || channelRecovery !== undefined || !inboundHealth!.shouldRestart()) return;
      const now = Date.now();
      if (now - lastChannelRecoveryAt < 60_000) return;
      lastChannelRecoveryAt = now;
      channelRecovery = (async () => {
        inboundHealth!.recordWebSocket("reconnecting");
        const previous = channel;
        await previous?.close();
        if (!acceptingNotifications) return;
        const replacement = createFeishuChannel();
        channel = replacement;
        await replacement.connect();
        inboundHealth!.recordWebSocket("connected");
        warn("Recovered an unhealthy Feishu inbound connection");
      })().catch(() => {
        inboundHealth?.recordWebSocket("error");
        warn("Unable to recover the Feishu inbound connection; retrying later");
      }).finally(() => {
        channelRecovery = undefined;
      });
    }, 15_000);
    channelWatchdog.unref?.();
    return {
      ...running,
      inboundRunner,
      close: async () => {
        // Accepted messages now outlive their WebSocket acknowledgement. Drain
        // that handoff while the orchestrator/App Server are still available.
        await messageInbox?.close();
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
    // Paginated histories retain a legacy path even after JSONL migration.
    // Their supported read boundary is thread/turns/list, not that path.
    path: (thread as CodexThread & { historyMode?: string }).historyMode === "paginated" ? null : thread.path,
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
            id: item.id,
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
