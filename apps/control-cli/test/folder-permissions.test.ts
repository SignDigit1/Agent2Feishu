import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { preflightMacOSFolderPermissions } from "../src/main.js";

describe("macOS folder permission preflight", () => {
  it("touches protected folders through the installed runtime without returning directory contents", async () => {
    const readDirectory = vi.fn(async (directory: string) => {
      if (directory.endsWith("/Documents")) throw Object.assign(new Error("denied"), { code: "EPERM" });
      if (directory.endsWith("/Downloads")) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return ["private-file.txt"];
    });

    await expect(preflightMacOSFolderPermissions({
      homeDirectory: "/Users/test",
      readDirectory,
    })).resolves.toEqual({
      folders: [
        { id: "desktop", name: "桌面", status: "granted" },
        { id: "documents", name: "文稿", status: "denied" },
        { id: "downloads", name: "下载", status: "unavailable" },
      ],
      allGranted: false,
    });
    expect(readDirectory.mock.calls.map(([directory]) => directory)).toEqual([
      path.join("/Users/test", "Desktop"),
      path.join("/Users/test", "Documents"),
      path.join("/Users/test", "Downloads"),
    ]);
    expect(JSON.stringify(await preflightMacOSFolderPermissions({ homeDirectory: "/empty", readDirectory: async () => ["private-file.txt"] })))
      .not.toContain("private-file.txt");
  });
});
