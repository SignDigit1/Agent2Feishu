import { describe, expect, it } from "vitest";

import { expectedChatName } from "../src/naming.js";

describe("expectedChatName", () => {
  it("keeps the task title visible instead of prefixing the project", () => {
    expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: false })).toBe("修复蓝牙");
  });

  it("prefixes an archived task name without adding its project", () => {
    // Break caught: failing to distinguish archived group names from active group names.
    expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: true })).toBe("[已归档] 修复蓝牙");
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
    expect(name).toBe("[已归档] 给VoiceApp/tool/debug_run运行脚本添加自动初始化audio_component的逻辑，如...");
  });

  it("applies an optional Agent prefix for Feishu group classification rules", () => {
    expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: false, prefix: "[AG]" })).toBe("[AG] 修复蓝牙");
    expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: true, prefix: "[AG]" })).toBe("[已归档] [AG] 修复蓝牙");
    expect(expectedChatName({ project: "harness", thread: "修复蓝牙", archived: false, prefix: "  " })).toBe("修复蓝牙");
  });
});
