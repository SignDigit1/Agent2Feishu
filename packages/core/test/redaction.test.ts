import { describe, expect, it } from "vitest";

import { redactForFeishu } from "../src/redaction.js";

describe("redactForFeishu", () => {
  it("removes an absolute local path and a token value from outbound text", () => {
    // Break caught: leaking a local absolute path or token value to Feishu.
    expect(redactForFeishu("see /Users/alice/work/a.ts and token=secret")).toBe("see a.ts and token=[REDACTED]");
  });

  it("redacts common secret-bearing key assignments", () => {
    // Break caught: leaking sensitive credential values under another supported key name.
    expect(redactForFeishu("api_key: sk-live-value\nauthorization=Bearer abc123")).toBe(
      "api_key: [REDACTED]\nauthorization=[REDACTED]",
    );
  });

  it("preserves an external HTTPS link", () => {
    // Break caught: treating the path portion of an external URL as a local absolute path.
    expect(redactForFeishu("Read https://example.com/docs/guide before continuing")).toBe(
      "Read https://example.com/docs/guide before continuing",
    );
  });
});
