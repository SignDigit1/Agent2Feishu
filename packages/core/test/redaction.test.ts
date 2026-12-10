import { describe, expect, it } from "vitest";

import { redactForFeishu, redactSecretsForFeishu } from "../src/redaction.js";

describe("redactForFeishu", () => {
  it("renders an asynchronous question reply as a quote and answer", () => {
    expect(redactForFeishu('<send_user_message_question_reply>\n[{"questionItemId":"internal-id","question":"导出哪种格式？","answer":"PNG 图片"}]\n</send_user_message_question_reply>')).toBe("↪ 引用\n│ 导出哪种格式？\n\n💬 输入\nPNG 图片");
  });
  it.each(["</in-app-browser-context>", "<in-app-browser-context>"])("omits ambient browser metadata ending in %s", (closing) => {
    expect(redactForFeishu(`\n<in-app-browser-context source="ambient-ui-state">\nInternal browser state\n${closing}\n\n## My request:\n设置宽度`)).toBe("设置宽度");
  });
  it("can redact only secrets while preserving diagnostic paths and logs", () => {
    expect(redactSecretsForFeishu("[ERROR] /Users/alice/work/a.ts\napi_key=sk-live\nAuthorization: Bearer abc123")).toBe(
      "[ERROR] /Users/alice/work/a.ts\napi_key=[REDACTED]\nAuthorization: [REDACTED]",
    );
  });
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

  it("redacts prefixed environment-style secret keys", () => {
    // Break caught: leaking values assigned to provider-prefixed environment variables.
    expect(redactForFeishu("OPENAI_API_KEY=sk-openai\nGITHUB_TOKEN=github-secret")).toBe(
      "OPENAI_API_KEY=[REDACTED]\nGITHUB_TOKEN=[REDACTED]",
    );
  });

  it("redacts complete Basic and Bearer authorization credentials", () => {
    // Break caught: redacting an authorization scheme while leaving its credential payload visible.
    expect(redactForFeishu("authorization=Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==\nauthorization: Bearer abc.def.ghi")).toBe(
      "authorization=[REDACTED]\nauthorization: [REDACTED]",
    );
  });

  it("redacts complete POSIX, Windows, and file-URL local paths while preserving HTTPS", () => {
    // Break caught: leaking path suffixes after a space, quote, or file URL scheme.
    expect(
      redactForFeishu(
        'POSIX /Users/alice/My Project/file.ts; Windows "C:\\Users\\alice\\My Project\\file.ts"; file:///Users/alice/My%20Project/file.ts; https://example.com/My%20Project/file.ts',
      ),
    ).toBe('POSIX file.ts; Windows "file.ts"; file.ts; https://example.com/My%20Project/file.ts');
  });

  it("redacts each POSIX path without consuming intervening prose or another path", () => {
    // Break caught: one greedy path match discards text and an earlier basename between two local paths.
    expect(redactForFeishu("First /a/x and second /b/y")).toBe("First x and second y");
  });

  it("redacts each Windows path without consuming intervening prose or another path", () => {
    // Break caught: one greedy Windows match discards text and an earlier basename between two local paths.
    expect(redactForFeishu("First C:\\a\\x and second C:\\b\\y")).toBe("First x and second y");
  });

  it("removes Codex-only annotation and citation markers while preserving the reply text", () => {
    expect(
      redactForFeishu(':codex-annotation{index="1"} 这是引用后的回答。\n依据资料citeturn1search0，继续说明。'),
    ).toBe("这是引用后的回答。\n依据资料，继续说明。");
  });

  it("renders Codex response annotations as a compact quoted user message", () => {
    expect(redactForFeishu(`# Response annotations:
Each item contains internal Codex transport instructions.
<response-annotations>
[{"text":"已改好并部署：","annotation":"测试下飞书引用"}]
</response-annotations>

## My request:

还是一堆奇奇怪怪的`)).toBe("↪ 引用\n│ 已改好并部署：\n\n💬 输入\n测试下飞书引用\n\n💬 补充输入\n还是一堆奇奇怪怪的");
  });

  it("keeps a selected quote even when it has no annotation text", () => {
    expect(redactForFeishu(`# Response annotations:
<response-annotations>
[{"text":"第三段引用"}]
</response-annotations>

## My request:`)).toBe("↪ 引用\n│ 第三段引用");
  });
});
