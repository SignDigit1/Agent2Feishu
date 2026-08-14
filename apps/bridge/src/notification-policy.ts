import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export type NotificationMode = "smart" | "always" | "never";

type LockProbe = () => Promise<string>;

function isNotificationMode(value: unknown): value is NotificationMode {
  return value === "smart" || value === "always" || value === "never";
}

export async function readNotificationMode(applicationSupportDirectory: string): Promise<NotificationMode> {
  try {
    const value = JSON.parse(await readFile(path.join(applicationSupportDirectory, "preferences.json"), "utf8")) as {
      notificationMode?: unknown;
    };
    return isNotificationMode(value.notificationMode) ? value.notificationMode : "smart";
  } catch {
    return "smart";
  }
}

export async function writeNotificationMode(
  applicationSupportDirectory: string,
  mode: NotificationMode,
): Promise<void> {
  if (!isNotificationMode(mode)) throw new Error("Invalid notification mode");
  await mkdir(applicationSupportDirectory, { recursive: true, mode: 0o700 });
  const target = path.join(applicationSupportDirectory, "preferences.json");
  const temporary = path.join(applicationSupportDirectory, `.preferences-${randomUUID()}.json`);
  await writeFile(temporary, `${JSON.stringify({ notificationMode: mode })}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
}

function runIoreg(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error !== null) reject(error);
      else resolve(stdout);
    });
  });
}

export async function isMacSessionLocked(probe: LockProbe = runIoreg): Promise<boolean> {
  try {
    const output = await probe();
    return /<key>IOConsoleLocked<\/key>\s*<true\s*\/>/u.test(output);
  } catch {
    return false;
  }
}

export async function shouldMentionOwner(
  mode: NotificationMode,
  readLockState: () => Promise<boolean> = isMacSessionLocked,
): Promise<boolean> {
  if (mode === "always") return true;
  if (mode === "never") return false;
  return readLockState();
}
