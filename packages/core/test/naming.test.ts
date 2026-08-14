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

  it("omits the project separator when Codex has no project section", () => {
    expect(expectedChatName({ project: null, thread: "修复蓝牙", archived: false })).toBe("修复蓝牙");
  });
});
