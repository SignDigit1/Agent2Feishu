import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runInstalledNotification } from "../src/main.js";

describe("installed notification preference", () => {
  it("defaults to smart and persists the user's selected mode before restarting", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-notification-"));
    const restart = vi.fn(async () => undefined);

    await expect(runInstalledNotification([], { applicationSupportDirectory: root, restart })).resolves.toEqual({ mode: "smart" });
    await expect(runInstalledNotification(["always"], { applicationSupportDirectory: root, restart })).resolves.toEqual({ mode: "always" });

    expect(restart).toHaveBeenCalledOnce();
    await expect(readFile(path.join(root, "preferences.json"), "utf8")).resolves.toBe('{"notificationMode":"always"}\n');
  });

  it("rejects an unknown mode without changing or restarting the bridge", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-notification-invalid-"));
    const restart = vi.fn(async () => undefined);

    await expect(runInstalledNotification(["locked-only"], { applicationSupportDirectory: root, restart })).rejects.toThrow("Invalid notification mode");

    expect(restart).not.toHaveBeenCalled();
  });
});
