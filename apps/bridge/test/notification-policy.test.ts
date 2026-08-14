import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  isMacSessionLocked,
  readNotificationMode,
  shouldMentionOwner,
  writeNotificationMode,
} from "../src/notification-policy.js";

describe("Feishu notification policy", () => {
  it("defaults to smart and accepts only the three persisted modes", async () => {
    // Break caught: an upgrade starts mentioning every reply or accepts a malformed preference.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-notification-"));
    await expect(readNotificationMode(root)).resolves.toBe("smart");

    for (const mode of ["smart", "always", "never"] as const) {
      await writeFile(path.join(root, "preferences.json"), `${JSON.stringify({ notificationMode: mode })}\n`, "utf8");
      await expect(readNotificationMode(root)).resolves.toBe(mode);
    }

    await writeFile(path.join(root, "preferences.json"), '{"notificationMode":"locked_only"}\n', "utf8");
    await expect(readNotificationMode(root)).resolves.toBe("smart");
  });

  it("reads only the macOS IOConsoleLocked boolean and fails quiet", async () => {
    // Break caught: a malformed or failed probe is interpreted as locked and creates an unwanted mention.
    await expect(isMacSessionLocked(async () => "<key>IOConsoleLocked</key><true/>" )).resolves.toBe(true);
    await expect(isMacSessionLocked(async () => "<key>IOConsoleLocked</key><false/>" )).resolves.toBe(false);
    await expect(isMacSessionLocked(async () => "<dict></dict>" )).resolves.toBe(false);
    await expect(isMacSessionLocked(async () => { throw new Error("ioreg unavailable"); })).resolves.toBe(false);
  });

  it("atomically persists one of the three user-selectable modes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-notification-write-"));

    await writeNotificationMode(root, "always");

    await expect(readNotificationMode(root)).resolves.toBe("always");
    await expect(readFile(path.join(root, "preferences.json"), "utf8")).resolves.toBe('{"notificationMode":"always"}\n');
  });

  it("mentions by user choice without probing lock state outside smart mode", async () => {
    // Break caught: always/never depend on the computer state, or smart mentions while the Mac is awake.
    const readLockState = vi.fn(async () => false);
    await expect(shouldMentionOwner("always", readLockState)).resolves.toBe(true);
    await expect(shouldMentionOwner("never", readLockState)).resolves.toBe(false);
    expect(readLockState).not.toHaveBeenCalled();

    await expect(shouldMentionOwner("smart", readLockState)).resolves.toBe(false);
    readLockState.mockResolvedValue(true);
    await expect(shouldMentionOwner("smart", readLockState)).resolves.toBe(true);
  });
});
