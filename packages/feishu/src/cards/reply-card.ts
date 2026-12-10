import type { ReplyState } from "@codex-feishu/core/contracts";
import { redactForFeishu, redactSecretsForFeishu } from "@codex-feishu/core/redaction";

export const REPLY_BODY_ELEMENT_ID = "reply_body";

export interface ReplyCardFooter {
  step?: string;
  elapsed?: string;
  model?: string;
  accessMode?: string;
}

export interface RenderReplyCardInput {
  state: ReplyState;
  body: string;
  footer: ReplyCardFooter;
  title?: string;
  streamingMode?: boolean;
  summary?: string;
  mentionOpenId?: string;
  stopTurnId?: string;
  redactionMode?: "default" | "secrets-only";
  process?: { content: string; expanded: boolean };
}

export interface ReplyCard {
  schema: "2.0";
  config: {
    update_multi: true;
    streaming_mode: boolean;
    summary: { content: string };
    streaming_config: {
      print_frequency_ms: { default: 70 };
      print_step: { default: 1 };
      print_strategy: "fast";
    };
  };
  header: {
    template: "blue" | "orange" | "green" | "red";
    title: { tag: "plain_text"; content: string };
  };
  body: { elements: Array<Record<string, unknown>> };
}

const presentation: Record<ReplyState, { template: ReplyCard["header"]["template"]; title: string }> = {
  queued: { template: "blue", title: "Codex 已排队" },
  "waiting-result": { template: "blue", title: "Codex 等待结果" },
  processing: { template: "blue", title: "Codex 正在处理" },
  "waiting-approval": { template: "orange", title: "等待授权" },
  completed: { template: "green", title: "Codex 回复" },
  failed: { template: "red", title: "执行失败" },
  interrupted: { template: "red", title: "执行已中断" },
};

const footerFields: Array<{ key: keyof ReplyCardFooter; label: string }> = [
  { key: "step", label: "当前步骤" },
  { key: "elapsed", label: "耗时" },
  { key: "model", label: "模型" },
  { key: "accessMode", label: "权限" },
];

function terminal(state: ReplyState): boolean {
  return state === "completed" || state === "failed" || state === "interrupted";
}

/**
 * Feishu Markdown treats the image target as an uploaded image key. Codex
 * replies commonly contain local paths or ordinary URLs instead, which makes
 * CardKit reject the whole card. Preserve the useful alt text and discard the
 * unusable target, while leaving fenced code examples unchanged.
 */
export function sanitizeReplyMarkdown(markdown: string): string {
  let fence: { character: "`" | "~"; length: number } | null = null;
  const parts = markdown.split(/(\r?\n)/u);
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index] ?? "";
    if (fence === null) {
      const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
      const marker = opening?.[1] ?? "";
      const character = marker[0];
      if (
        (character === "`" || character === "~") &&
        !(character === "`" && (opening?.[2] ?? "").includes("`"))
      ) {
        fence = { character, length: marker.length };
        continue;
      }
      parts[index] = line.replace(
        /!\[([^\]\r\n]*)\]\(\s*(?:<[^>\r\n]*>|[^)\r\n]*)\s*\)/gu,
        (_match, alt: string) => alt.trim().length === 0 ? "[图片]" : `[图片：${alt.trim()}]`,
      );
      continue;
    }
    const escaped = fence.character === "`" ? "`" : "~";
    if (new RegExp(`^ {0,3}${escaped}{${fence.length},}[ \\t]*$`, "u").test(line)) fence = null;
  }
  return parts.join("");
}

export function replySummary(body: string, fallback: string): string {
  const firstLine = body
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return fallback;
  const sentence = firstLine.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/u)?.[0] ?? firstLine;
  return Array.from(sentence).slice(0, 120).join("");
}

export function renderReplyCard(input: RenderReplyCardInput): ReplyCard {
  const statePresentation = presentation[input.state];
  const title = input.title ?? statePresentation.title;
  const redact = input.redactionMode === "secrets-only" ? redactSecretsForFeishu : redactForFeishu;
  const body = sanitizeReplyMarkdown(redact(input.body));
  const streamingMode = input.streamingMode ?? !terminal(input.state);
  const mention = terminal(input.state) && input.mentionOpenId !== undefined && /^[A-Za-z0-9_-]+$/u.test(input.mentionOpenId)
    ? `<at id="${input.mentionOpenId}"></at>\n`
    : "";
  const columns = footerFields.flatMap(({ key, label }) => {
    const value = input.footer[key];
    if (value === undefined || value.length === 0) return [];
    return [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [{ tag: "markdown", content: `**${label}**\n${redact(value)}` }],
      },
    ];
  });
  const elements: Array<Record<string, unknown>> = [
    { tag: "markdown", element_id: REPLY_BODY_ELEMENT_ID, content: `${mention}${body}` },
  ];
  if (input.process !== undefined && input.process.content.trim().length > 0) {
    elements.push({
      tag: "collapsible_panel",
      expanded: input.process.expanded,
      header: {
        title: { tag: "plain_text", content: "处理过程" },
        vertical_align: "center",
      },
      elements: [{
        tag: "markdown",
        content: sanitizeReplyMarkdown(redactSecretsForFeishu(input.process.content)),
      }],
    });
  }
  if (columns.length > 0) {
    elements.push(
      { tag: "hr" },
      { tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns },
    );
  }
  if (!terminal(input.state) && input.stopTurnId !== undefined && /^[A-Za-z0-9_-]+$/u.test(input.stopTurnId)) {
    elements.push({
      tag: "button",
      type: "danger",
      width: "fill",
      text: { tag: "plain_text", content: "停止任务" },
      behaviors: [{ type: "callback", value: { action: "stop", turnId: input.stopTurnId } }],
    });
  }
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      streaming_mode: streamingMode,
      summary: {
        content: input.summary ?? (streamingMode ? title : replySummary(body, title)),
      },
      streaming_config: {
        print_frequency_ms: { default: 70 },
        print_step: { default: 1 },
        print_strategy: "fast",
      },
    },
    header: {
      template: statePresentation.template,
      title: { tag: "plain_text", content: title },
    },
    body: { elements },
  };
}
