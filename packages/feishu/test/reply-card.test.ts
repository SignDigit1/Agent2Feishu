import { describe, expect, it } from "vitest";

import { renderReplyCard } from "../src/cards/reply-card.js";

const footer = {
  step: "检查改动",
  elapsed: "12 秒",
  model: "gpt-5",
  accessMode: "workspace-write",
};

describe("renderReplyCard", () => {
  it("does not label queued or historically unfinished turns as running", () => {
    expect(renderReplyCard({ state: "queued", body: "", footer: {} }).header.title.content).toBe("Codex 已排队");
    expect(renderReplyCard({ state: "waiting-result", body: "", footer: {} }).header.title.content).toBe("Codex 等待结果");
  });
  it("renders a secret-redacted process panel expanded while running and collapsed after completion", () => {
    const processing = renderReplyCard({
      state: "processing",
      body: "",
      footer: {},
      process: { content: "**思考摘要**\n正在检查\n\n- 执行 token=secret-value", expanded: true },
    });
    const panel = processing.body.elements.find((element) => element.tag === "collapsible_panel");
    expect(panel).toMatchObject({ tag: "collapsible_panel", expanded: true });
    expect(JSON.stringify(panel)).toContain("处理过程");
    expect(JSON.stringify(panel)).not.toContain("secret-value");

    const completed = renderReplyCard({
      state: "completed",
      body: "完成",
      footer: {},
      process: { content: "**执行轨迹**\n- ✓ 测试通过", expanded: false },
    });
    expect(completed.body.elements.find((element) => element.tag === "collapsible_panel")).toMatchObject({ expanded: false });
  });

  it("renders the Card JSON 2.0 body and structured footer with the state theme", () => {
    // Break caught: a state renders the wrong title/theme or flattens the footer into unstructured body Markdown.
    expect(renderReplyCard({ state: "processing", body: "", footer }).header.template).toBe("blue");
    expect(renderReplyCard({ state: "completed", body: "Done", footer }).header.template).toBe("green");

    expect(renderReplyCard({ state: "waiting-approval", body: "请确认", footer })).toEqual(
      {
        "body": {
          "elements": [
            {
              "content": "请确认",
              "element_id": "reply_body",
              "tag": "markdown",
            },
            {
              "tag": "hr",
            },
            {
              "columns": [
                {
                  "elements": [
                    {
                      "content": "**当前步骤**\n检查改动",
                      "tag": "markdown",
                    },
                  ],
                  "tag": "column",
                  "weight": 1,
                  "width": "weighted",
                },
                {
                  "elements": [
                    {
                      "content": "**耗时**\n12 秒",
                      "tag": "markdown",
                    },
                  ],
                  "tag": "column",
                  "weight": 1,
                  "width": "weighted",
                },
                {
                  "elements": [
                    {
                      "content": "**模型**\ngpt-5",
                      "tag": "markdown",
                    },
                  ],
                  "tag": "column",
                  "weight": 1,
                  "width": "weighted",
                },
                {
                  "elements": [
                    {
                      "content": "**权限**\nworkspace-write",
                      "tag": "markdown",
                    },
                  ],
                  "tag": "column",
                  "weight": 1,
                  "width": "weighted",
                },
              ],
              "flex_mode": "none",
              "horizontal_spacing": "8px",
              "tag": "column_set",
            },
          ],
        },
        "config": {
          "streaming_config": {
            "print_frequency_ms": {
              "default": 70,
            },
            "print_step": {
              "default": 1,
            },
            "print_strategy": "fast",
          },
          "streaming_mode": true,
          "summary": {
            "content": "等待授权",
          },
          "update_multi": true,
        },
        "header": {
          "template": "orange",
          "title": {
            "content": "等待授权",
            "tag": "plain_text",
          },
        },
        "schema": "2.0",
      },
    );
  });

  it("uses the first non-empty sentence as the terminal summary and caps it at 120 Unicode scalars", () => {
    // Break caught: UTF-16 slicing splits an emoji surrogate pair or a later paragraph replaces the first sentence.
    const firstSentence = `结果${"😀".repeat(130)}。`;
    const card = renderReplyCard({
      state: "completed",
      body: `\n\n${firstSentence} 后续句子。\n第二段。`,
      footer: {},
    });

    expect(card.config.streaming_mode).toBe(false);
    expect(Array.from(card.config.summary.content)).toHaveLength(120);
    expect(card.config.summary.content).toBe(`结果${"😀".repeat(118)}`);
    expect(JSON.stringify(card)).not.toContain("任务设置");
    expect(JSON.stringify(card)).not.toContain("task-settings-open");
  });

  it("keeps task settings out of reply cards because the chat has one pinned settings card", () => {
    const processing = renderReplyCard({ state: "processing", body: "处理中", footer: {} });
    const completed = renderReplyCard({ state: "completed", body: "完成", footer: {} });
    expect(JSON.stringify(processing)).not.toContain("task-settings-open");
    expect(JSON.stringify(completed)).not.toContain("task-settings-open");
  });

  it("renders a stop action only while a Feishu-started turn is running", () => {
    const processing = renderReplyCard({
      state: "processing",
      body: "处理中",
      footer: {},
      stopTurnId: "turn-feishu-1",
    });
    const completed = renderReplyCard({
      state: "completed",
      body: "完成",
      footer: {},
      stopTurnId: "turn-feishu-1",
    });

    expect(processing.body.elements.at(-1)).toEqual({
      tag: "button",
      type: "danger",
      width: "fill",
      text: { tag: "plain_text", content: "停止任务" },
      behaviors: [{ type: "callback", value: { action: "stop", turnId: "turn-feishu-1" } }],
    });
    expect(JSON.stringify(completed)).not.toContain("停止任务");
  });

  it("ends a summary at adjacent CJK sentence punctuation without requiring whitespace", () => {
    // Break caught: Chinese sentences on one line are merged because the boundary parser expects a following space.
    const card = renderReplyCard({ state: "completed", body: "第一句。第二句。", footer: {} });

    expect(card.config.summary.content).toBe("第一句。");
  });

  it("redacts body and footer content at the rendering boundary", () => {
    // Break caught: an absolute path or secret reaches a CardKit payload when an upstream caller forgets to redact it.
    const card = renderReplyCard({
      state: "failed",
      body: "See /Users/alice/project/result.txt token=secret-value",
      footer: { step: "Read /tmp/private.log", model: "api_key: private" },
    });
    const serialized = JSON.stringify(card);

    expect(serialized).toContain("result.txt token=[REDACTED]");
    expect(serialized).toContain("private.log");
    expect(serialized).toContain("api_key: [REDACTED]");
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("/tmp/");
    expect(card.header.template).toBe("red");
  });

  it("preserves diagnostic details in secret-only error cards", () => {
    const card = renderReplyCard({
      state: "failed",
      body: "[ERROR] /Users/alice/project/result.txt token=secret-value",
      footer: {},
      redactionMode: "secrets-only",
    });
    const serialized = JSON.stringify(card);

    expect(serialized).toContain("[ERROR] /Users/alice/project/result.txt token=[REDACTED]");
  });

  it("mentions the owner only in a terminal reply body", () => {
    // Break caught: processing updates notify the owner, or the chosen terminal mention is omitted.
    const processing = renderReplyCard({
      state: "processing",
      body: "正在处理",
      footer: {},
      mentionOpenId: "ou-owner",
    });
    const completed = renderReplyCard({
      state: "completed",
      body: "最终回复",
      footer: {},
      mentionOpenId: "ou-owner",
    });

    expect(processing.body.elements[0]?.content).toBe("正在处理");
    expect(completed.body.elements[0]?.content).toBe('<at id="ou-owner"></at>\n最终回复');
  });
});
