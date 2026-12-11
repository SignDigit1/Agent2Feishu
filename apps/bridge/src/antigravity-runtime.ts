import { createRequire } from "node:module";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { AntigravityEndpoint } from "@codex-feishu/antigravity/conversation-service";
import type { ConversationChainedEvent } from "@codex-feishu/antigravity/inbound-adapter";
import type { SyncStore } from "@codex-feishu/core/store";

import type { CredentialStore } from "./credentials.js";
import type { BridgeRuntimePaths } from "./runtime-paths.js";

/**
 * Isolated Keychain service identifiers for the Antigravity Feishu bot.
 * Strictly separate from `com.codex-feishu-sync.*` so Codex and Antigravity
 * never share bot credentials or tokens.
 */
export const ANTIGRAVITY_KEYCHAIN_SERVICES = {
  appId: "com.antigravity-feishu-sync.app-id",
  appSecret: "com.antigravity-feishu-sync.app-secret",
  ownerOpenId: "com.antigravity-feishu-sync.owner-open-id",
  installNonce: "com.antigravity-feishu-sync.install-nonce",
  stagedAppId: "com.antigravity-feishu-sync.staged-app-id",
  stagedAppSecret: "com.antigravity-feishu-sync.staged-app-secret",
  userOAuth: "com.antigravity-feishu-sync.user-oauth",
} as const;

export const ANTIGRAVITY_LAUNCH_AGENT_LABEL = "com.antigravity-feishu-sync.bridge";
export const ANTIGRAVITY_APP_NAME = "Antigravity Feishu Sync";

/**
 * Returns per-user isolated runtime paths for the Antigravity Feishu bridge.
 * Never overlaps with `Codex Feishu Sync`.
 */
export function antigravityRuntimePaths(home = homedir(), platform = process.platform): BridgeRuntimePaths {
  const applicationSupportDirectory =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", ANTIGRAVITY_APP_NAME)
      : path.join(home, ".local", "share", "antigravity-feishu-sync");
  return {
    applicationSupportDirectory,
    databasePath: path.join(applicationSupportDirectory, "sync.sqlite"),
    runDirectory: path.join(applicationSupportDirectory, "run"),
  };
}

export function antigravityHookSocketPath(paths: BridgeRuntimePaths): string {
  return path.join(paths.runDirectory, "bridge.sock");
}

export function antigravityLsEndpointPath(paths: BridgeRuntimePaths): string {
  return path.join(paths.runDirectory, "ls-endpoint.json");
}

export function antigravitySidecarSocketPath(paths: BridgeRuntimePaths): string {
  return path.join(paths.runDirectory, "sidecar.sock");
}

export function antigravityConfigPath(paths: BridgeRuntimePaths): string {
  return path.join(paths.applicationSupportDirectory, "config.json");
}

export function antigravityUserOAuthPath(paths: BridgeRuntimePaths): string {
  return path.join(paths.applicationSupportDirectory, "user-oauth.json");
}

/**
 * Isolated mode-0600 file-backed CredentialStore for Antigravity's Feishu user
 * OAuth bundle, strictly separate from Codex's Keychain entries.
 */
export class AntigravityFileCredentialStore implements CredentialStore {
  readonly #filePath: string;

  constructor(paths: BridgeRuntimePaths) {
    this.#filePath = antigravityUserOAuthPath(paths);
  }

  async set(_service: string, secret: Uint8Array): Promise<void> {
    await mkdir(path.dirname(this.#filePath), { recursive: true, mode: 0o700 });
    await writeFile(this.#filePath, Buffer.from(secret), { mode: 0o600 });
    await chmod(this.#filePath, 0o600);
  }

  async get(_service: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.#filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async delete(_service: string): Promise<void> {
    await rm(this.#filePath, { force: true });
  }
}

export interface AntigravityBridgeConfigFile {
  botOpenId: string;
  ownerOpenId?: string;
  appId: string;
  appSecret: string;
  installNonce: string;
  defaultModel?: string;
  chatNamePrefix?: string;
}

export async function readAntigravityBridgeConfig(
  paths: BridgeRuntimePaths,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AntigravityBridgeConfigFile> {
  let fileConfig: Partial<AntigravityBridgeConfigFile> = {};
  try {
    const raw = await readFile(antigravityConfigPath(paths), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      fileConfig = parsed as Partial<AntigravityBridgeConfigFile>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const appId = env.ANTIGRAVITY_FEISHU_APP_ID?.trim() || fileConfig.appId?.trim();
  const appSecret = env.ANTIGRAVITY_FEISHU_APP_SECRET?.trim() || fileConfig.appSecret?.trim();
  const botOpenId = env.ANTIGRAVITY_FEISHU_BOT_OPEN_ID?.trim() || fileConfig.botOpenId?.trim();
  const ownerOpenId = env.ANTIGRAVITY_FEISHU_OWNER_OPEN_ID?.trim() || fileConfig.ownerOpenId?.trim();
  const installNonce = env.ANTIGRAVITY_FEISHU_SYNC_INSTALL_NONCE?.trim() || fileConfig.installNonce?.trim();
  const defaultModel = env.ANTIGRAVITY_FEISHU_DEFAULT_MODEL?.trim() || fileConfig.defaultModel?.trim();
  const chatNamePrefix =
    env.ANTIGRAVITY_FEISHU_CHAT_NAME_PREFIX !== undefined
      ? env.ANTIGRAVITY_FEISHU_CHAT_NAME_PREFIX.trim()
      : fileConfig.chatNamePrefix?.trim();

  if (!appId || !appSecret || !botOpenId || !installNonce) {
    throw new Error(
      `Missing Antigravity Feishu bot configuration. Set ANTIGRAVITY_FEISHU_{APP_ID,APP_SECRET,BOT_OPEN_ID} and ANTIGRAVITY_FEISHU_SYNC_INSTALL_NONCE or populate ${antigravityConfigPath(paths)}.`,
    );
  }

  return {
    appId,
    appSecret,
    botOpenId,
    ...(ownerOpenId ? { ownerOpenId } : {}),
    installNonce,
    ...(defaultModel ? { defaultModel } : {}),
    ...(chatNamePrefix !== undefined ? { chatNamePrefix } : {}),
  };
}

export async function saveAntigravityOwnerOpenId(
  paths: BridgeRuntimePaths,
  ownerOpenId: string,
): Promise<void> {
  const configPath = antigravityConfigPath(paths);
  const raw = await readFile(configPath, "utf8");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  parsed.ownerOpenId = ownerOpenId;
  await writeFile(configPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600);
}

export async function writeAntigravityLsEndpoint(
  paths: BridgeRuntimePaths,
  endpoint: AntigravityEndpoint,
): Promise<void> {
  await mkdir(paths.runDirectory, { recursive: true, mode: 0o700 });
  const filePath = antigravityLsEndpointPath(paths);
  await writeFile(
    filePath,
    JSON.stringify({
      lsAddress: endpoint.lsAddress,
      csrfToken: endpoint.csrfToken,
      updatedAt: Date.now(),
    }),
    { mode: 0o600 },
  );
  await chmod(filePath, 0o600);
}

/**
 * Re-binds an existing Feishu group from a completed/idle desktop conversation
 * to its newly created chained continuation conversation so the same Feishu
 * group stays transparently linked to the active desktop conversation.
 */
export function rebindChainedConversationInStore(
  store: Pick<SyncStore, "findThreadChatMapping" | "markChatMappingState" | "bindThreadChat">,
  event: ConversationChainedEvent,
): { chatId: string } | null {
  const existing = store.findThreadChatMapping(event.previousConversationId);
  if (existing === null) return null;

  store.markChatMappingState(existing.chatId, "inactive");
  store.bindThreadChat({
    threadId: event.newConversationId,
    chatId: existing.chatId,
    projectKey: existing.projectKey,
    cwd: existing.cwd ?? null,
    expectedName: event.title ?? existing.expectedName,
  });
  return { chatId: existing.chatId };
}

/**
 * Lists previous conversation IDs previously bound to the same Feishu group
 * (newest first), excluding `deletedConversationId`, so inbound wake-ups can
 * fall back to the surviving original conversation if a chained one was deleted.
 */
interface ReadonlySqliteStatement<TResult> {
  get(...params: unknown[]): TResult | undefined;
  all(...params: unknown[]): TResult[];
}

interface ReadonlySqliteDatabase {
  prepare<TResult>(sql: string): ReadonlySqliteStatement<TResult>;
  close(): void;
}

function loadBetterSqlite3(): new (
  filename: string,
  options?: { readonly?: boolean },
) => ReadonlySqliteDatabase {
  const loader = typeof require === "function" ? require : createRequire(import.meta.url);
  return loader("better-sqlite3") as new (
    filename: string,
    options?: { readonly?: boolean },
  ) => ReadonlySqliteDatabase;
}

export function findPreviousGroupConversations(
  databasePath: string,
  deletedConversationId: string,
): string[] {
  let db: ReadonlySqliteDatabase | undefined;
  try {
    const DatabaseCtor = loadBetterSqlite3();
    db = new DatabaseCtor(databasePath, { readonly: true });
    const current = db
      .prepare<{ chat_id: string }>("SELECT chat_id FROM chats WHERE thread_id = ? ORDER BY id DESC LIMIT 1")
      .get(deletedConversationId);
    if (!current) return [];
    const rows = db
      .prepare<{ thread_id: string }>(
        "SELECT thread_id FROM chats WHERE chat_id = ? AND thread_id != ? ORDER BY id DESC",
      )
      .all(current.chat_id, deletedConversationId);
    return rows.map((row) => row.thread_id);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
