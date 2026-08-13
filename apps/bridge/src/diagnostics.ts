import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import type { SyncStore } from "@codex-feishu/core/store";

export interface DoctorInput {
  versions: { bridge: string; codex: string; sdk: string };
  capabilities: { desktopThreadRead: boolean; feishuWebSocket: boolean; cardKit: boolean };
  connection: {
    bridge: "running" | "stopped";
    feishu: "connected" | "disconnected";
    codex: "available" | "unavailable";
  };
  queueCounts: { inbound: number; outbound: number; approvals: number };
  identifiers: { projects: string[]; chats: string[]; threads: string[] };
  sensitiveContext?: unknown;
}

export type RecoveryState = "pending" | "completed" | "failed" | "needs_confirmation";

function identifier(kind: string, value: string): string {
  return `sha256:${createHash("sha256").update(`${kind}:${value}`).digest("hex").slice(0, 16)}`;
}

function safeVersion(value: string): string {
  return /^[A-Za-z0-9._+-]{1,80}$/u.test(value) ? value : "unknown";
}

/** JSON doctor output is constructed from an explicit allow-list, never an object dump. */
export function renderDoctorReport(input: DoctorInput): string {
  const safeCount = (value: number) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return `${JSON.stringify({
    versions: {
      bridge: safeVersion(input.versions.bridge),
      codex: safeVersion(input.versions.codex),
      sdk: safeVersion(input.versions.sdk),
    },
    capabilities: {
      desktopThreadRead: input.capabilities.desktopThreadRead === true,
      feishuWebSocket: input.capabilities.feishuWebSocket === true,
      cardKit: input.capabilities.cardKit === true,
    },
    connection: input.connection,
    queueCounts: {
      inbound: safeCount(input.queueCounts.inbound),
      outbound: safeCount(input.queueCounts.outbound),
      approvals: safeCount(input.queueCounts.approvals),
    },
    identifiers: {
      projects: input.identifiers.projects.map((value) => identifier("project", value)),
      chats: input.identifiers.chats.map((value) => identifier("chat", value)),
      threads: input.identifiers.threads.map((value) => identifier("thread", value)),
    },
  }, null, 2)}\n`;
}

export function recoverInterruptedOperation(input: {
  state: "pending" | "running" | "completed" | "failed";
  terminalEvent: "completed" | "failed" | null;
}): RecoveryState {
  if (input.terminalEvent !== null) return input.terminalEvent;
  if (input.state === "running") return "needs_confirmation";
  return input.state;
}

export async function maintainDailyBackups(input: {
  store: Pick<SyncStore, "checkpointWal" | "backupTo">;
  backupDirectory: string;
  now?: Date;
  retainDays?: number;
}): Promise<string> {
  const retainDays = input.retainDays ?? 7;
  if (!Number.isInteger(retainDays) || retainDays < 1) throw new Error("retainDays must be positive");
  await mkdir(input.backupDirectory, { recursive: true, mode: 0o700 });
  input.store.checkpointWal();
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  const destination = path.join(input.backupDirectory, `${day}.sqlite`);
  const temporary = path.join(input.backupDirectory, `.${day}.${randomUUID()}.tmp`);
  try {
    await input.store.backupTo(temporary);
    await rm(destination, { force: true });
    await rename(temporary, destination);
    await chmod(destination, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
  const backups = (await readdir(input.backupDirectory))
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.sqlite$/u.test(name))
    .sort()
    .reverse();
  await Promise.all(backups.slice(retainDays).map((name) => rm(path.join(input.backupDirectory, name), { force: true })));
  return destination;
}

export function startDailyDatabaseMaintenance(input: {
  store: Pick<SyncStore, "checkpointWal" | "backupTo">;
  backupDirectory: string;
  intervalMs?: number;
  onError?(error: unknown): void;
}): { initial: Promise<string>; close(): void } {
  const run = () => maintainDailyBackups(input).catch((error) => {
    input.onError?.(error);
    throw error;
  });
  const initial = run();
  const timer = setInterval(() => { void run().catch(() => undefined); }, input.intervalMs ?? 24 * 60 * 60 * 1_000);
  timer.unref?.();
  return { initial, close: () => clearInterval(timer) };
}
