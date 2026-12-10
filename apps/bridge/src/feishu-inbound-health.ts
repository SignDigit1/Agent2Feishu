import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const FEISHU_INBOUND_HEALTH_FILE = "feishu-inbound-health.json";
export const FEISHU_INBOUND_HEALTH_STALE_MS = 90_000;

export type FeishuWebSocketState = "connecting" | "connected" | "reconnecting" | "error";

export interface FeishuInboundHealthSnapshot {
  version: 1;
  processStartedAt: number;
  updatedAt: number;
  websocketState: FeishuWebSocketState;
  activeChatCount: number;
  lastHistoryAttemptAt: number | null;
  lastHistorySuccessAt: number | null;
  lastInboundMessageAt: number | null;
}

export interface FeishuHistoryHealthUpdate {
  checkedAt: number;
  activeChatCount: number;
  successfulChatCount: number;
  failedChatCount: number;
}

export function isFeishuInboundHealthy(
  snapshot: FeishuInboundHealthSnapshot,
  now = Date.now(),
  staleMs = FEISHU_INBOUND_HEALTH_STALE_MS,
): boolean {
  if (now - snapshot.updatedAt > staleMs) return false;
  if (snapshot.activeChatCount === 0) {
    return snapshot.websocketState === "connecting" || snapshot.websocketState === "connected" || snapshot.websocketState === "reconnecting";
  }
  if (snapshot.lastHistorySuccessAt !== null && now - snapshot.lastHistorySuccessAt <= staleMs) return true;
  return now - snapshot.processStartedAt <= staleMs && snapshot.websocketState !== "error";
}

export async function readFeishuInboundHealth(runDirectory: string): Promise<FeishuInboundHealthSnapshot | null> {
  try {
    const parsed = JSON.parse(await readFile(path.join(runDirectory, FEISHU_INBOUND_HEALTH_FILE), "utf8")) as Partial<FeishuInboundHealthSnapshot>;
    if (
      parsed.version !== 1 ||
      typeof parsed.processStartedAt !== "number" ||
      typeof parsed.updatedAt !== "number" ||
      !["connecting", "connected", "reconnecting", "error"].includes(parsed.websocketState ?? "") ||
      typeof parsed.activeChatCount !== "number" ||
      (parsed.lastHistoryAttemptAt !== null && typeof parsed.lastHistoryAttemptAt !== "number") ||
      (parsed.lastHistorySuccessAt !== null && typeof parsed.lastHistorySuccessAt !== "number") ||
      (parsed.lastInboundMessageAt !== null && typeof parsed.lastInboundMessageAt !== "number")
    ) return null;
    return parsed as FeishuInboundHealthSnapshot;
  } catch {
    return null;
  }
}

export interface FeishuInboundHealthMonitorOptions {
  runDirectory: string;
  now?: () => number;
  heartbeatMs?: number;
  warn?(message: string): void;
}

export class FeishuInboundHealthMonitor {
  readonly #options: FeishuInboundHealthMonitorOptions;
  readonly #now: () => number;
  readonly #target: string;
  readonly #temporary: string;
  readonly #snapshot: FeishuInboundHealthSnapshot;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #writeTail = Promise.resolve();
  #closed = false;
  #lastHistoryPersistAt = 0;

  constructor(options: FeishuInboundHealthMonitorOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#target = path.join(options.runDirectory, FEISHU_INBOUND_HEALTH_FILE);
    this.#temporary = `${this.#target}.${process.pid}.tmp`;
    const now = this.#now();
    this.#snapshot = {
      version: 1,
      processStartedAt: now,
      updatedAt: now,
      websocketState: "connecting",
      activeChatCount: 0,
      lastHistoryAttemptAt: null,
      lastHistorySuccessAt: null,
      lastInboundMessageAt: null,
    };
  }

  async start(): Promise<void> {
    if (this.#heartbeat !== undefined) return;
    await mkdir(this.#options.runDirectory, { recursive: true, mode: 0o700 });
    await this.#persist();
    this.#heartbeat = setInterval(() => { void this.#persist(); }, this.#options.heartbeatMs ?? 15_000);
    this.#heartbeat.unref?.();
  }

  recordWebSocket(state: FeishuWebSocketState): void {
    this.#snapshot.websocketState = state;
    void this.#persist();
  }

  recordHistory(update: FeishuHistoryHealthUpdate): void {
    const activeChatCountChanged = this.#snapshot.activeChatCount !== update.activeChatCount;
    this.#snapshot.activeChatCount = update.activeChatCount;
    this.#snapshot.lastHistoryAttemptAt = update.checkedAt;
    if (update.successfulChatCount > 0 || update.activeChatCount === 0) {
      this.#snapshot.lastHistorySuccessAt = update.checkedAt;
    }
    if (activeChatCountChanged || update.checkedAt - this.#lastHistoryPersistAt >= 5_000) {
      this.#lastHistoryPersistAt = update.checkedAt;
      void this.#persist();
    }
  }

  recordInboundMessage(): void {
    this.#snapshot.lastInboundMessageAt = this.#now();
    void this.#persist();
  }

  shouldRestart(staleMs = FEISHU_INBOUND_HEALTH_STALE_MS): boolean {
    return !isFeishuInboundHealthy(this.#snapshot, this.#now(), staleMs);
  }

  async flush(): Promise<void> {
    await this.#writeTail;
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#heartbeat !== undefined) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = undefined;
    }
    await this.#writeTail;
    await Promise.allSettled([unlink(this.#target), unlink(this.#temporary)]);
  }

  #persist(): Promise<void> {
    if (this.#closed) return this.#writeTail;
    this.#snapshot.updatedAt = this.#now();
    const body = `${JSON.stringify(this.#snapshot)}\n`;
    this.#writeTail = this.#writeTail.then(async () => {
      await writeFile(this.#temporary, body, { mode: 0o600 });
      await rename(this.#temporary, this.#target);
    }).catch(() => {
      this.#options.warn?.("Unable to persist Feishu inbound health state");
    });
    return this.#writeTail;
  }
}
