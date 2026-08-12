import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("plugin packaging", () => {
  it("uses one stable plugin name and the default hooks discovery path", async () => {
    const manifest = JSON.parse(await readFile("plugins/codex-feishu-sync/.codex-plugin/plugin.json", "utf8"));
    const hooks = JSON.parse(await readFile("plugins/codex-feishu-sync/hooks/hooks.json", "utf8"));
    expect(manifest.name).toBe("codex-feishu-sync");
    expect(manifest.version).toMatch(/^0\.1\.0/);
    expect(manifest.hooks).toBeUndefined();
    expect(Object.keys(hooks.hooks)).toEqual(expect.arrayContaining(["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]));
  });
});
