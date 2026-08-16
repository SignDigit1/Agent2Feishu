import { describe, expect, it } from "vitest";

import { expectedChatName } from "../src/naming.js";

describe("expectedChatName", () => {
  it("uses the project and thread name for an active task", () => {
    // Break caught: omitting either source name or adding an archive prefix to active tasks.
    expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: false })).toBe("harness | 修复蓝牙");
  });

  it("prefixes an archived task name without changing its source names", () => {
    // Break caught: failing to distinguish archived group names from active group names.
    expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: true })).toBe("[已归档] harness | 修复蓝牙");
  });

  it("omits the project separator when Codex has no project group", () => {
    expect(expectedChatName({ project: null, thread: "修复蓝牙", archived: false })).toBe("修复蓝牙");
  });

  it("matches Feishu's canonical truncation for long group names", () => {
    const name = expectedChatName({
      project: "harness",
      thread: "给VoiceApp/tool/debug_run运行脚本添加自动初始化audio_component的逻辑，如果能够正常工作就继续完成后续任务",
      archived: true,
    });

    expect(Array.from(name)).toHaveLength(64);
    expect(name).toBe("[已归档] harness | 给VoiceApp/tool/debug_run运行脚本添加自动初始化audio_comp...");
  });
});
