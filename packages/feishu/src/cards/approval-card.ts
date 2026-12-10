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
  header: { template: "orange" | "blue" | "green" | "grey"; title: { tag: "plain_text"; content: string } };
  body: { elements: Array<Record<string, unknown>> };
}

export type ApprovalTerminalStatus = "allowed" | "denied" | "cancelled" | "expired" | "resolved";

const labels: Record<ApprovalCardButton, string> = {
  "allow-once": "允许一次",
  "allow-session": "本会话允许",
  "always-allow": "始终允许",
  "always-allow-exact": "始终允许（仅此操作）",
  deny: "拒绝",
  cancel: "取消",
};

function approvalExpiryLabel(expiresAt: number): string {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(expiresAt));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")} ${value("hour")}:${value("minute")}`;
}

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
    width: "fill",
    type: decision === "deny" || decision === "cancel" ? "danger" : "primary",
    text: { tag: "plain_text", content: labels[decision] },
    behaviors: [{
      type: "callback",
      value: {
        action: "approval",
        decision,
        requestId: input.requestId,
        nonce: input.nonce,
        threadId: input.threadId,
        turnId: input.turnId,
      } satisfies ApprovalCallbackValue,
    }],
  }));
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "orange", title: { tag: "plain_text", content: "等待 Codex 授权" } },
    body: {
      elements: [
        { tag: "markdown", content: input.summary },
        { tag: "markdown", content: `有效至 ${approvalExpiryLabel(input.expiresAt)}` },
        ...actions,
      ],
    },
  };
}

export function renderApprovalTerminalCard(input: { status: ApprovalTerminalStatus }): ApprovalCard {
  const presentation = {
    allowed: { template: "green", title: "已允许" },
    denied: { template: "grey", title: "已拒绝" },
    cancelled: { template: "grey", title: "已取消" },
    expired: { template: "grey", title: "审批已失效" },
    resolved: { template: "grey", title: "审批已结束" },
  } as const;
  const selected = presentation[input.status];
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: selected.template, title: { tag: "plain_text", content: selected.title } },
    body: { elements: [{
      tag: "markdown",
      content: input.status === "allowed"
        ? "已允许"
        : input.status === "resolved" ? "已在电脑端处理，或请求已由 Codex 撤销。"
        : selected.title,
    }] },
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

export const STANDARD_SERVICE_TIER_OPTION = "__standard__";
export type ProcessDisplayMode = "off" | "compact" | "detailed";

export function renderTaskSettingsCard(input: {
  currentModel: string | null;
  currentEffort: string | null;
  currentServiceTier: string | null;
  currentProcessDisplayMode?: ProcessDisplayMode;
  currentInputMode?: "queue" | "steer";
  models: TaskSettingsModelOption[];
  saved?: boolean;
}): ApprovalCard {
  const processDisplayMode = input.currentProcessDisplayMode ?? "compact";
  const inputMode = input.currentInputMode ?? "queue";
  const current = input.models.find((model) => model.model === input.currentModel);
  const currentLabel = current?.displayName ?? input.currentModel ?? "暂时无法读取";
  const effectiveEffort = current?.supportedReasoningEfforts.some((option) => option.reasoningEffort === input.currentEffort)
    ? input.currentEffort
    : current?.defaultReasoningEffort ?? null;
  const effectiveServiceTier = current?.serviceTiers.some((tier) => tier.id === input.currentServiceTier)
    ? input.currentServiceTier
    : current?.defaultServiceTier ?? null;
  const includesImplicitStandardTier = current !== undefined && current.defaultServiceTier === null && !current.serviceTiers.some((tier) => tier.id === "standard");
  const serviceTierOptions = current === undefined
    ? []
    : [
        ...(includesImplicitStandardTier ? [{ id: STANDARD_SERVICE_TIER_OPTION, name: "标准", description: "标准速度" }] : []),
        ...current.serviceTiers,
      ];
  const selectedServiceTier = effectiveServiceTier === null && includesImplicitStandardTier
    ? STANDARD_SERVICE_TIER_OPTION
    : effectiveServiceTier;
  const formElements: Array<Record<string, unknown>> = [];
  if (current !== undefined && current.supportedReasoningEfforts.length > 0) {
    formElements.push({
      tag: "select_static",
      name: "effort",
      width: "fill",
      required: true,
      placeholder: { tag: "plain_text", content: "选择推理强度" },
      ...(effectiveEffort === null ? {} : { initial_option: effectiveEffort }),
      options: current.supportedReasoningEfforts.map((option) => ({
        text: { tag: "plain_text", content: effortLabel(option.reasoningEffort) },
        value: option.reasoningEffort,
      })),
    });
  }
  if (current !== undefined && serviceTierOptions.length > 0) {
    formElements.push({
      tag: "select_static",
      name: "serviceTier",
      width: "fill",
      required: true,
      placeholder: { tag: "plain_text", content: "选择推理速度" },
      ...(selectedServiceTier === null ? {} : { initial_option: selectedServiceTier }),
      options: serviceTierOptions.map((tier) => ({
        text: { tag: "plain_text", content: tier.name },
        value: tier.id,
      })),
    });
  }
  formElements.push({
    tag: "select_static",
    name: "processDisplayMode",
    width: "fill",
    required: true,
    placeholder: { tag: "plain_text", content: "选择过程展示方式" },
    initial_option: processDisplayMode,
    options: [
      { text: { tag: "plain_text", content: "关闭" }, value: "off" },
      { text: { tag: "plain_text", content: "精简" }, value: "compact" },
      { text: { tag: "plain_text", content: "详细" }, value: "detailed" },
    ],
  });
  formElements.push({
    tag: "select_static",
    name: "inputMode",
    width: "fill",
    required: true,
    placeholder: { tag: "plain_text", content: "选择飞书输入方式" },
    initial_option: inputMode,
    options: [
      { text: { tag: "plain_text", content: "排队：作为下一轮输入" }, value: "queue" },
      { text: { tag: "plain_text", content: "直接引导：补充到当前运行回合" }, value: "steer" },
    ],
  });
  formElements.push({
    tag: "button",
    name: "save",
    form_action_type: "submit",
    width: "fill",
    type: "primary",
    text: { tag: "plain_text", content: "保存设置" },
    behaviors: [{ type: "callback", value: { action: "task-settings-save", model: current?.model ?? "" } }],
  });
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "blue", title: { tag: "plain_text", content: "任务设置" } },
    body: { elements: [
      { tag: "markdown", content: `**飞书输入方式** · ${inputMode === "steer" ? "直接引导" : "排队"}\n直接引导需要运行中的当前回合；发送失败不会自动改为排队。` },
      { tag: "markdown", content: `${input.saved === true ? "✅ 设置已保存，从下一条飞书输入开始生效。\n\n" : ""}**模型** · ${currentLabel}\n\n**当前配置**\n模型：${currentLabel}\n推理强度：${effectiveEffort === null ? "无" : effortLabel(effectiveEffort)}\n推理速度：${effectiveServiceTier === null ? "标准" : current?.serviceTiers.find((tier) => tier.id === effectiveServiceTier)?.name ?? effectiveServiceTier}\n过程展示：${processDisplayMode === "off" ? "关闭" : processDisplayMode === "detailed" ? "详细" : "精简"}` },
      {
        tag: "select_static",
        name: "modelPreview",
        width: "fill",
        placeholder: { tag: "plain_text", content: "选择模型" },
        ...(current === undefined ? {} : { initial_option: current.model }),
        options: input.models.map((model) => ({
          text: { tag: "plain_text", content: model.displayName },
          value: model.model,
        })),
        behaviors: [{ type: "callback", value: { action: "task-model-preview" } }],
      },
      { tag: "markdown", content: "**推理与过程展示**" },
      { tag: "form", name: "taskSettings", elements: formElements },
    ] },
  };
}

/** Project paths stay local; Feishu receives only display labels and opaque references. */
export function renderNewTaskProjectCard(input: { requestRef: string; projects: NewTaskProjectOption[] }): ApprovalCard {
  const choices = [
    ...input.projects.map((project) => ({ label: project.label, projectRef: project.projectRef })),
    { label: "最近", projectRef: "recent" },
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

export function renderNewTaskProjectErrorCard(): ApprovalCard {
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "orange", title: { tag: "plain_text", content: "无法创建 Codex 任务" } },
    body: { elements: [
      {
        tag: "markdown",
        content: "Codex Feishu Sync 无法访问所选项目或其配置。请在 Mac 的“系统设置 → 隐私与安全性 → 文件与文件夹”中允许 **Codex Feishu Sync** 访问对应目录，然后回到原项目卡再次点击。",
      },
    ] },
  };
}
