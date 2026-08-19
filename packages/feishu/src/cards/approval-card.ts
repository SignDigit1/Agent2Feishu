export type ApprovalCardKind = "command" | "file" | "permissions";
export type ApprovalCardButton = "allow-once" | "allow-session" | "always-allow" | "always-allow-exact" | "deny" | "cancel";

export interface ApprovalDecisionCapabilities {
  kind: ApprovalCardKind;
  availableDecisions: readonly string[];
  proposedExecpolicyAmendment?: unknown;
  canPersistExactRule?: boolean;
}

export interface ApprovalCallbackValue {
  action: "approval";
  decision: ApprovalCardButton;
  requestId: string;
  nonce: string;
  threadId: string;
  turnId: string;
}

export interface ApprovalCardInput extends ApprovalDecisionCapabilities {
  requestId: string;
  nonce: string;
  threadId: string;
  turnId: string;
  expiresAt: number;
  summary: string;
}

export interface ApprovalCard {
  schema: "2.0";
  config: { update_multi: true };
  header: { template: "orange" | "blue"; title: { tag: "plain_text"; content: string } };
  body: { elements: Array<Record<string, unknown>> };
}

const labels: Record<ApprovalCardButton, string> = {
  "allow-once": "允许一次",
  "allow-session": "本会话允许",
  "always-allow": "始终允许",
  "always-allow-exact": "始终允许（仅此操作）",
  deny: "拒绝",
  cancel: "取消",
};

/** Returns only protocol capabilities; the UI never invents a persistent grant. */
export function decisionButtons(input: ApprovalDecisionCapabilities): ApprovalCardButton[] {
  const available = new Set(input.availableDecisions);
  const buttons: ApprovalCardButton[] = [];
  if (available.has("accept")) buttons.push("allow-once");
  if (input.kind === "command" && input.proposedExecpolicyAmendment != null && available.has("acceptWithExecpolicyAmendment")) {
    buttons.push("always-allow");
  } else if (input.kind === "command" && input.canPersistExactRule === true && available.has("accept")) {
    buttons.push("always-allow-exact");
  } else if (available.has("acceptForSession")) {
    buttons.push("allow-session");
  }
  if (available.has("decline")) buttons.push("deny");
  if (available.has("cancel")) buttons.push("cancel");
  return buttons;
}

export function renderApprovalCard(input: ApprovalCardInput): ApprovalCard {
  const actions = decisionButtons(input).map((decision) => ({
    tag: "button",
    type: decision === "deny" || decision === "cancel" ? "danger" : "primary",
    text: { tag: "plain_text", content: labels[decision] },
    value: {
      action: "approval",
      decision,
      requestId: input.requestId,
      nonce: input.nonce,
      threadId: input.threadId,
      turnId: input.turnId,
    } satisfies ApprovalCallbackValue,
  }));
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "orange", title: { tag: "plain_text", content: "等待 Codex 授权" } },
    body: {
      elements: [
        { tag: "markdown", content: input.summary },
        { tag: "note", elements: [{ tag: "plain_text", content: `请求将在 ${input.expiresAt} 失效` }] },
        ...(actions.length === 0 ? [] : [{ tag: "action", actions }]),
      ],
    },
  };
}

export interface ProjectModeConfirmationCardInput {
  challengeId: string;
  nonce: string;
  threadId: string;
  projectRef: string;
  targetMode: "full-access";
  expiresAt: number;
}

export function renderProjectModeConfirmationCard(input: ProjectModeConfirmationCardInput): ApprovalCard {
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "orange", title: { tag: "plain_text", content: "确认开启完全访问" } },
    body: { elements: [
      { tag: "markdown", content: "完全访问将允许 Codex 在本机以非沙箱方式执行操作。请再次确认。" },
      { tag: "action", actions: [{
        tag: "button",
        type: "danger",
        text: { tag: "plain_text", content: "确认开启完全访问" },
        value: {
          action: "project-mode-confirm",
          challengeId: input.challengeId,
          nonce: input.nonce,
          threadId: input.threadId,
          projectRef: input.projectRef,
          targetMode: input.targetMode,
          expiresAt: input.expiresAt,
        },
      }] },
    ] },
  };
}

export function renderProjectModeCard(input: { threadId: string; projectRef: string; currentMode: string }): ApprovalCard {
  const modes = ["read-only", "workspace-write", "full-access"] as const;
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "orange", title: { tag: "plain_text", content: "项目权限模式" } },
    body: { elements: [
      { tag: "markdown", content: `当前权限：${input.currentMode}` },
      { tag: "action", actions: modes.map((targetMode) => ({
        tag: "button", type: targetMode === "full-access" ? "danger" : "default",
        text: { tag: "plain_text", content: targetMode },
        value: { action: "project-mode-request", threadId: input.threadId, projectRef: input.projectRef, targetMode },
      })) },
    ] },
  };
}

export interface NewTaskProjectOption {
  projectRef: string;
  label: string;
}

export interface TaskSettingsModelOption {
  model: string;
  displayName: string;
  isDefault: boolean;
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
  defaultReasoningEffort: string;
  serviceTiers: Array<{ id: string; name: string; description: string }>;
  defaultServiceTier: string | null;
}

const effortLabels: Record<string, string> = {
  none: "无",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
};

function effortLabel(effort: string): string {
  return effortLabels[effort] ?? effort;
}

export function renderTaskSettingsCard(input: {
  currentModel: string | null;
  currentEffort: string | null;
  currentServiceTier: string | null;
  models: TaskSettingsModelOption[];
}): ApprovalCard {
  const current = input.models.find((model) => model.model === input.currentModel) ?? input.models.find((model) => model.isDefault) ?? input.models[0];
  const currentLabel = current?.displayName ?? "跟随 Codex 默认设置";
  const effectiveEffort = input.currentEffort ?? current?.defaultReasoningEffort ?? null;
  const effectiveServiceTier = input.currentServiceTier ?? current?.defaultServiceTier ?? null;
  const effortButtons = current?.supportedReasoningEfforts.map((option) => ({
    tag: "button",
    width: "fill",
    type: option.reasoningEffort === effectiveEffort ? "primary" : "default",
    text: { tag: "plain_text", content: `${effortLabel(option.reasoningEffort)}${option.reasoningEffort === current.defaultReasoningEffort ? "（默认）" : ""}` },
    behaviors: [{ type: "callback", value: { action: "task-effort-select", effort: option.reasoningEffort } }],
  })) ?? [];
  const serviceTierButtons = current?.serviceTiers.map((tier) => ({
    tag: "button",
    width: "fill",
    type: tier.id === effectiveServiceTier ? "primary" : "default",
    text: { tag: "plain_text", content: `${tier.name}${tier.id === current.defaultServiceTier ? "（默认）" : ""}` },
    behaviors: [{ type: "callback", value: { action: "task-service-tier-select", serviceTier: tier.id } }],
  })) ?? [];
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "blue", title: { tag: "plain_text", content: "任务设置" } },
    body: { elements: [
      { tag: "markdown", content: `**模型**\n当前模型：${currentLabel}\n选择后从下一条飞书输入开始生效。` },
      ...input.models.map((model) => ({
        tag: "button",
        width: "fill",
        type: model.model === input.currentModel ? "primary" : "default",
        text: { tag: "plain_text", content: `${model.displayName}${model.isDefault ? "（默认）" : ""}` },
        behaviors: [{ type: "callback", value: { action: "task-model-select", model: model.model } }],
      })),
      { tag: "hr" },
      { tag: "markdown", content: `**推理强度**\n${effectiveEffort === null ? "当前模型没有可切换的推理强度。" : `当前：${effortLabel(effectiveEffort)}`}` },
      ...effortButtons,
      { tag: "hr" },
      { tag: "markdown", content: `**推理速度**\n${effectiveServiceTier === null ? "当前模型没有可切换的速度档位。" : `当前：${current?.serviceTiers.find((tier) => tier.id === effectiveServiceTier)?.name ?? effectiveServiceTier}`}` },
      ...serviceTierButtons,
    ] },
  };
}

/** Project paths stay local; Feishu receives only display labels and opaque references. */
export function renderNewTaskProjectCard(input: { requestRef: string; projects: NewTaskProjectOption[] }): ApprovalCard {
  const choices = [
    ...input.projects.map((project) => ({ label: project.label, projectRef: project.projectRef })),
    { label: "不关联项目", projectRef: "recent" },
  ];
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "blue", title: { tag: "plain_text", content: "新建 Codex 任务" } },
    body: { elements: [
      { tag: "markdown", content: "请选择这个任务使用的项目。选择后会绑定当前群，并把你的第一条消息交给 Codex。" },
      ...choices.map((choice) => ({
        tag: "button",
        width: "fill",
        type: choice.projectRef === "recent" ? "default" : "primary",
        text: { tag: "plain_text", content: choice.label },
        behaviors: [{
          type: "callback",
          value: { action: "manual-task-create", requestRef: input.requestRef, projectRef: choice.projectRef },
        }],
      })),
    ] },
  };
}
