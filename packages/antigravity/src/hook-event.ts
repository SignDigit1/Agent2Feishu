import path from "node:path";

import type { HookEnvelope } from "@codex-feishu/core/contracts";
import { z } from "zod";

import {
  extractLastAssistantMessageWithStep,
  type ExtractedAssistantMessage,
} from "./transcript.js";

export type AntigravityHookEventName = "SessionStart" | "PreInvocation" | "PreToolUse" | "PostToolUse" | "Stop";

/** Marker prefix on internal relay conversations used to wake idle desktop sessions via `send_message`. */
export const FEISHU_RELAY_PROMPT_PREFIX = "[FEISHU_RELAY_INTERNAL]";
/** Marker prefix on relayed Feishu messages delivered into an existing desktop conversation. */
export const FEISHU_RELAYED_MESSAGE_PREFIX = "[来自飞书的用户消息]";

const antigravityHookEventSchema = z.enum(["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"]);

const rawAntigravityHookInputSchema = z.object({
  conversationId: z.string().min(1),
  hookEventName: antigravityHookEventSchema,
  cwd: z.string().min(1).optional(),
  workspacePaths: z.array(z.string()).optional().default([]),
  transcriptPath: z.string().min(1).optional(),
  artifactDirectoryPath: z.string().min(1).optional(),
  modelName: z.string().min(1).nullish(),
  lastUserInput: z.string().nullish(),
  invocationNum: z.number().int().nonnegative().optional(),
  initialNumSteps: z.number().int().nonnegative().optional(),
  stepIdx: z.number().int().nonnegative().optional(),
  toolCall: z
    .object({
      id: z.string().optional(),
      name: z.string().min(1),
      args: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  executionNum: z.number().int().nonnegative().optional(),
  terminationReason: z.string().optional(),
  error: z.string().optional(),
  fullyIdle: z.boolean().optional(),
  continuationActive: z.boolean().optional().default(false),
});

export type RawAntigravityHookInput = z.infer<typeof rawAntigravityHookInputSchema>;

/**
 * Antigravity hooks use strict protojson parsing on stdout:
 * - `PreToolUse` returns `{ decision: "allow" }`
 * - `Stop` returns `{}` or `{ decision: "continue", reason: "..." }`
 * - `SessionStart`, `PreInvocation`, `PostToolUse` return `{}`
 */
export type AntigravityHookResponse =
  | Record<string, never>
  | { decision: "allow" }
  | { decision: "continue"; reason: string };

export interface NormalizedAntigravityHook {
  hookEventName: AntigravityHookEventName;
  envelope: HookEnvelope | null;
  transcriptPath: string | null;
}

function resolveCwd(parsed: RawAntigravityHookInput): string {
  if (parsed.cwd && parsed.cwd.trim().length > 0) return parsed.cwd;
  const firstWorkspace = parsed.workspacePaths.find((candidate) => candidate.trim().length > 0);
  return firstWorkspace ?? process.cwd();
}

function formatPreToolUseNotification(toolCall: RawAntigravityHookInput["toolCall"]): string | null {
  if (!toolCall) return null;
  const args = toolCall.args ?? {};

  if (toolCall.name === "ask_question") {
    const rawQuestions = Array.isArray(args.questions) ? args.questions : [];
    const lines: string[] = ["⏸️ **Antigravity 正在等待你的选择**（请回到桌面端点击选项）"];
    rawQuestions.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const q = item as { question?: unknown; options?: unknown };
      const title = typeof q.question === "string" ? q.question.trim() : "";
      if (title.length > 0) {
        lines.push("", `${index + 1}. ${title}`);
      }
      if (Array.isArray(q.options)) {
        for (const opt of q.options) {
          if (typeof opt === "string" && opt.trim().length > 0) {
            lines.push(`   - ${opt.trim()}`);
          }
        }
      }
    });
    return lines.join("\n");
  }

  if (toolCall.name === "write_file" || toolCall.name === "edit_file") {
    const meta = args.ArtifactMetadata;
    if (!meta || typeof meta !== "object" || (meta as { RequestFeedback?: unknown }).RequestFeedback !== true) {
      return null;
    }
    const filePath = typeof args.Path === "string" ? args.Path : "";
    const fileName = filePath ? path.basename(filePath) : "计划文档";
    const summary = typeof (meta as { Summary?: unknown }).Summary === "string"
      ? (meta as { Summary: string }).Summary.trim()
      : "";
    const lines = [
      "⏸️ **Antigravity 已生成计划书等待确认**（请回到桌面端审阅并点击 Proceed）",
      "",
      `- 文件：\`${fileName}\``,
    ];
    if (summary.length > 0) {
      lines.push(`- 摘要：${summary.slice(0, 300)}`);
    }
    return lines.join("\n");
  }

  return null;
}

/**
 * Normalizes an Antigravity camelCase hook stdin payload into the shared
 * `HookEnvelope` used by the Feishu bridge.
 *
 * Returns `envelope: null` for intermediate `PreInvocation` calls (`invocationNum > 0`)
 * so the hook client can fast-return `{}` without extra IPC traffic.
 */
export async function normalizeAntigravityHookInput(
  input: unknown,
  options: {
    readLastAssistantMessage?: (transcriptPath: string) => Promise<string | ExtractedAssistantMessage | null>;
    nowMs?: () => number;
  } = {},
): Promise<NormalizedAntigravityHook> {
  const parsed = rawAntigravityHookInputSchema.parse(input);
  const cwd = resolveCwd(parsed);
  const transcriptPath = parsed.transcriptPath ?? null;
  const timestamp = options.nowMs ? options.nowMs() : Date.now();
  const trimmedUserInput = parsed.lastUserInput?.trimStart() ?? "";

  // Completely ignore internal relay conversations so they never create Feishu groups or emit messages.
  if (trimmedUserInput.startsWith(FEISHU_RELAY_PROMPT_PREFIX)) {
    return { hookEventName: parsed.hookEventName, envelope: null, transcriptPath };
  }

  if (parsed.hookEventName === "PreInvocation") {
    // Only treat the first model invocation in a turn as UserPromptSubmit.
    if (parsed.invocationNum !== undefined && parsed.invocationNum > 0) {
      return { hookEventName: parsed.hookEventName, envelope: null, transcriptPath };
    }
    // Never echo internal Feishu-originated continuation or relayed prompts back into the Feishu group.
    if (
      trimmedUserInput.startsWith("[飞书续接桌面会话 ") ||
      trimmedUserInput.startsWith(FEISHU_RELAYED_MESSAGE_PREFIX)
    ) {
      return { hookEventName: parsed.hookEventName, envelope: null, transcriptPath };
    }
    return {
      hookEventName: parsed.hookEventName,
      transcriptPath,
      envelope: {
        sessionId: parsed.conversationId,
        turnId: parsed.initialNumSteps !== undefined ? `${parsed.conversationId}:turn-${parsed.initialNumSteps}` : null,
        event: "UserPromptSubmit",
        cwd,
        model: parsed.modelName ?? null,
        prompt: parsed.lastUserInput ?? null,
        toolName: null,
        hookId: parsed.initialNumSteps !== undefined ? `pre-${parsed.conversationId}-${parsed.initialNumSteps}` : null,
        hookTimestamp: timestamp,
        lastAssistantMessage: null,
        stopHookActive: false,
      },
    };
  }

  if (parsed.hookEventName === "SessionStart") {
    return {
      hookEventName: parsed.hookEventName,
      transcriptPath,
      envelope: {
        sessionId: parsed.conversationId,
        turnId: null,
        event: "SessionStart",
        cwd,
        model: parsed.modelName ?? null,
        prompt: null,
        toolName: null,
        hookId: `session-start-${parsed.conversationId}`,
        hookTimestamp: timestamp,
        lastAssistantMessage: null,
        stopHookActive: false,
      },
    };
  }

  if (parsed.hookEventName === "PreToolUse") {
    const notice = formatPreToolUseNotification(parsed.toolCall);
    if (notice === null) {
      return { hookEventName: "PreToolUse", envelope: null, transcriptPath };
    }
    const callKey = parsed.toolCall?.id ?? (parsed.stepIdx !== undefined ? `step-${parsed.stepIdx}` : String(timestamp));
    const notifyTurnKey = `${parsed.conversationId}:wait-${callKey}`;
    return {
      hookEventName: "PreToolUse",
      transcriptPath,
      envelope: {
        sessionId: parsed.conversationId,
        turnId: notifyTurnKey,
        event: "Stop",
        cwd,
        model: parsed.modelName ?? null,
        prompt: parsed.lastUserInput ?? null,
        toolName: parsed.toolCall?.name ?? null,
        hookId: `pretool-notify-${notifyTurnKey}`,
        hookTimestamp: timestamp,
        lastAssistantMessage: notice,
        stopHookActive: false,
      },
    };
  }

  if (parsed.hookEventName === "PostToolUse") {
    return {
      hookEventName: parsed.hookEventName,
      transcriptPath,
      envelope: {
        sessionId: parsed.conversationId,
        turnId: null,
        event: "PostToolUse",
        cwd,
        model: parsed.modelName ?? null,
        prompt: null,
        toolName: parsed.toolCall?.name ?? null,
        hookId: parsed.toolCall?.id
          ? `tool-${parsed.toolCall.id}`
          : parsed.stepIdx !== undefined
            ? `tool-step-${parsed.stepIdx}`
            : null,
        hookTimestamp: timestamp,
        lastAssistantMessage: null,
        stopHookActive: false,
      },
    };
  }

  // Stop event: extract final assistant response and monotonic step_index from
  // transcript.jsonl. Note that Antigravity resets `executionNum` to 0 on every
  // new user turn, so using `step_index` prevents cross-turn deduplication.
  const reader = options.readLastAssistantMessage ?? extractLastAssistantMessageWithStep;
  let lastAssistantMessage: string | null = null;
  let lastStepIndex: number | null = null;
  if (transcriptPath !== null) {
    try {
      const extracted = await reader(transcriptPath);
      if (typeof extracted === "string") {
        lastAssistantMessage = extracted;
      } else if (extracted !== null) {
        lastAssistantMessage = extracted.text;
        lastStepIndex = extracted.stepIndex;
      }
    } catch {
      lastAssistantMessage = null;
    }
  }

  const stopTurnKey =
    lastStepIndex !== null
      ? `${parsed.conversationId}:step-${lastStepIndex}`
      : `${parsed.conversationId}:stop-${parsed.executionNum ?? 0}-${timestamp}`;

  return {
    hookEventName: "Stop",
    transcriptPath,
    envelope: {
      sessionId: parsed.conversationId,
      turnId: stopTurnKey,
      event: "Stop",
      cwd,
      model: parsed.modelName ?? null,
      prompt: parsed.lastUserInput ?? null,
      toolName: null,
      hookId: `stop-${stopTurnKey}`,
      hookTimestamp: timestamp,
      lastAssistantMessage,
      stopHookActive: parsed.continuationActive,
    },
  };
}

/**
 * Renders a strict protojson-compliant response for Antigravity hooks.
 * Only `Stop` accepts `{ decision: "continue", reason }`; all other events return `{}`.
 */
export function renderAntigravityHookResponse(
  hookEventName: AntigravityHookEventName,
  continuationPrompt: string | null,
): AntigravityHookResponse {
  if (hookEventName === "PreToolUse") {
    return { decision: "allow" };
  }
  if (hookEventName !== "Stop" || continuationPrompt === null || continuationPrompt.trim().length === 0) {
    return {};
  }
  return {
    decision: "continue",
    reason: continuationPrompt,
  };
}
