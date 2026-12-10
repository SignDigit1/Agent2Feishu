import { describe, expect, it } from "vitest";

import { decisionButtons, renderApprovalCard, renderApprovalTerminalCard, renderNewTaskProjectCard, renderNewTaskProjectErrorCard, renderProjectModeConfirmationCard, renderProjectModeCard, renderTaskSettingsCard } from "../src/cards/approval-card.js";

describe("approval cards", () => {
  it("only renders protocol decisions that this request supports", () => {
    // Break caught: a card claiming a durable approval that the App Server did not offer.
    expect(decisionButtons({
      kind: "command",
      availableDecisions: ["accept", "decline"],
      proposedExecpolicyAmendment: ["pnpm", "test"],
    })).toEqual(["allow-once", "deny"]);

    expect(decisionButtons({
      kind: "command",
      availableDecisions: ["accept", "acceptForSession", "decline"],
    })).toEqual(["allow-once", "allow-session", "deny"]);
  });

  it("uses Card JSON 2.0 callback values bound to the approval identity", () => {
    // Break caught: Card JSON 1.0 action containers are rejected by CardKit 2.0,
    // leaving a durable approval pending without any visible decision card.
    const card = renderApprovalCard({
      requestId: "req-1",
      nonce: "nonce-1",
      threadId: "thr-1",
      turnId: "turn-1",
      kind: "file",
      availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
      expiresAt: 1_000,
      summary: "需要写入文件",
    });

    expect(card.schema).toBe("2.0");
    expect(card.body.elements.some((element) => element.tag === "action")).toBe(false);
    expect(card.body.elements.some((element) => element.tag === "note")).toBe(false);
    expect(card.body.elements).toContainEqual(expect.objectContaining({
      tag: "markdown",
      content: expect.stringContaining("有效至 1970-01-01 08:00"),
    }));
    expect(card.body.elements.filter((element) => element.tag === "button")).toEqual(expect.arrayContaining([
      expect.objectContaining({ behaviors: [expect.objectContaining({ type: "callback", value: expect.objectContaining({ action: "approval", decision: "allow-once", requestId: "req-1", nonce: "nonce-1", threadId: "thr-1", turnId: "turn-1" }) })] }),
      expect.objectContaining({ behaviors: [expect.objectContaining({ type: "callback", value: expect.objectContaining({ action: "approval", decision: "allow-session" }) })] }),
      expect.objectContaining({ behaviors: [expect.objectContaining({ type: "callback", value: expect.objectContaining({ action: "approval", decision: "deny" }) })] }),
      expect.objectContaining({ behaviors: [expect.objectContaining({ type: "callback", value: expect.objectContaining({ action: "approval", decision: "cancel" }) })] }),
    ]));
  });

  it.each([
    ["allowed", "green", "已允许"],
    ["denied", "grey", "已拒绝"],
    ["cancelled", "grey", "已取消"],
    ["expired", "grey", "审批已失效"],
    ["resolved", "grey", "审批已结束"],
  ] as const)("renders terminal approval state %s without actionable buttons", (status, template, title) => {
    // Break caught: a completed or stale approval still presents buttons that
    // appear actionable and can be clicked again.
    const card = renderApprovalTerminalCard({ status });
    expect(card.header).toEqual(expect.objectContaining({
      template,
      title: { tag: "plain_text", content: title },
    }));
    expect(card.body.elements.some((element) => element.tag === "button" || element.tag === "action")).toBe(false);
  });

  it("shows that the approval was allowed", () => {
    // Break caught: a successful approval only says "allowed", leaving the
    // owner unsure whether Codex actually resumed the interrupted task.
    const card = renderApprovalTerminalCard({ status: "allowed" });

    expect(card.body.elements).toContainEqual({
      tag: "markdown",
      content: "已允许",
    });
  });

  it("keeps an approved card focused on the approval result", () => {
    const card = renderApprovalTerminalCard({ status: "allowed" });

    expect(card.body.elements).toContainEqual({
      tag: "markdown",
      content: "已允许",
    });
  });

  it("keeps project identity opaque in mode callbacks", () => {
    // Break caught: a card callback exposing a workspace path/project key to Feishu.
    const picker = renderProjectModeCard({ threadId: "thr-1", projectRef: "project:9f1c", currentMode: "workspace-write" });
    const confirm = renderProjectModeConfirmationCard({ challengeId: "challenge-1", nonce: "nonce-1", threadId: "thr-1", projectRef: "project:9f1c", targetMode: "full-access", expiresAt: 1_000 });
    const serialized = JSON.stringify([picker, confirm]);
    expect(serialized).toContain("project:9f1c");
    expect(serialized).not.toContain("/Users/alice/private/repo");
    expect(serialized).not.toContain("projectKey");
  });

  it("renders manual task project choices without exposing local paths", () => {
    const card = renderNewTaskProjectCard({
      requestRef: "manual-group:opaque",
      projects: [{ projectRef: "project:opaque", label: "VoiceApp" }],
    });
    const serialized = JSON.stringify(card);
    const buttons = card.body.elements.filter((element) => element.tag === "button");
    expect(card.body.elements.some((element) => element.tag === "action")).toBe(false);
    expect(buttons).toEqual(expect.arrayContaining([
      expect.objectContaining({
        behaviors: [expect.objectContaining({ type: "callback", value: expect.objectContaining({ action: "manual-task-create", requestRef: "manual-group:opaque" }) })],
      }),
    ]));
    expect(serialized).toContain("VoiceApp");
    expect(serialized).toContain("最近");
    expect(serialized).toContain("manual-task-create");
    expect(serialized).not.toContain("/Users/alice/private/VoiceApp");
  });

  it("renders an actionable retry message when a project cannot be opened", () => {
    const serialized = JSON.stringify(renderNewTaskProjectErrorCard());
    expect(serialized).toContain("无法创建 Codex 任务");
    expect(serialized).toContain("文件与文件夹");
    expect(serialized).toContain("再次点击");
  });

  it("renders the current model and dynamic model choices", () => {
    const card = renderTaskSettingsCard({
      currentModel: "gpt-fast",
      currentEffort: "high",
      currentServiceTier: "fast",
      currentProcessDisplayMode: "detailed",
      currentInputMode: "steer",
      models: [
        { model: "gpt-smart", displayName: "Smart", isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: "medium", serviceTiers: [], defaultServiceTier: null },
        {
          model: "gpt-fast", displayName: "Fast", isDefault: false,
          supportedReasoningEfforts: [
            { reasoningEffort: "medium", description: "均衡" },
            { reasoningEffort: "high", description: "深入" },
          ],
          defaultReasoningEffort: "medium",
          serviceTiers: [
            { id: "standard", name: "标准", description: "标准速度" },
            { id: "fast", name: "快速", description: "更快返回" },
          ],
          defaultServiceTier: "standard",
        },
      ],
    });
    const serialized = JSON.stringify(card);
    expect(serialized).toContain("任务设置");
    expect(serialized).toContain("模型** · Fast");
    expect(serialized).toContain("当前配置");
    expect(serialized).toContain("模型：Fast");
    expect(serialized).toContain("推理强度：高");
    expect(serialized).toContain("推理速度：快速");
    expect(serialized).toContain("过程展示：详细");
    expect(serialized).toContain('"name":"processDisplayMode"');
    expect(serialized).toContain('"name":"inputMode"');
    expect(serialized).toContain('"initial_option":"steer"');
    expect(serialized).toContain("不会自动改为排队");
    expect(serialized).toContain("select_static");
    expect(serialized).toContain("task-model-preview");
    expect(serialized).toContain("推理强度");
    expect(serialized).toContain("推理速度");
    expect(serialized).toContain("task-settings-save");
    expect(serialized).toContain("form_action_type");
    expect(serialized).toContain("保存设置");
    expect(card.body.elements.filter((element) => element.tag === "select_static")).toHaveLength(1);
    expect(card.body.elements.filter((element) => element.tag === "form")).toHaveLength(1);
    expect(serialized).toContain("gpt-smart");
    expect(serialized).not.toContain("默认");
  });

  it("renders Codex standard speed alongside additional service tiers", () => {
    const card = renderTaskSettingsCard({
      currentModel: "gpt-5.6-sol",
      currentEffort: "high",
      currentServiceTier: null,
      models: [{
        model: "gpt-5.6-sol", displayName: "GPT-5.6-Codex", isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "high", description: "深入" }],
        defaultReasoningEffort: "low",
        serviceTiers: [{ id: "priority", name: "Priority", description: "更快返回" }],
        defaultServiceTier: null,
      }],
    });
    const serialized = JSON.stringify(card);
    expect(serialized).toContain("推理速度：标准");
    expect(serialized).toContain('"initial_option":"__standard__"');
    expect(serialized).toContain('"content":"标准"');
    expect(serialized).toContain('"content":"Priority"');
  });
});
