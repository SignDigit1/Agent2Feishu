import type { HookEnvelope } from "@codex-feishu/core/contracts";
import { z } from "zod";

const hookEventSchema = z.enum(["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]);

const rawHookInputSchema = z.object({
  session_id: z.string().min(1),
  turn_id: z.string().min(1).nullish(),
  cwd: z.string().min(1),
  hook_event_name: hookEventSchema,
  model: z.string().min(1).nullish(),
  prompt: z.string().nullish(),
  tool_name: z.string().min(1).nullish(),
  hook_id: z.string().min(1).nullish(),
  event_id: z.string().min(1).nullish(),
  timestamp: z.number().finite().nullish(),
  last_assistant_message: z.string().nullish(),
  stop_hook_active: z.boolean().optional().default(false),
});

export type HookResponse = Record<string, never> | { decision: "block"; reason: string };

export function normalizeHookInput(input: unknown): HookEnvelope {
  const parsed = rawHookInputSchema.parse(input);
  return {
    sessionId: parsed.session_id,
    turnId: parsed.turn_id ?? null,
    event: parsed.hook_event_name,
    cwd: parsed.cwd,
    model: parsed.model ?? null,
    prompt: parsed.prompt ?? null,
    toolName: parsed.tool_name ?? null,
    hookId: parsed.hook_id ?? parsed.event_id ?? null,
    hookTimestamp: parsed.timestamp ?? null,
    lastAssistantMessage: parsed.last_assistant_message ?? null,
    stopHookActive: parsed.stop_hook_active,
  };
}

export function renderHookResponse(continuationPrompt: string | null): HookResponse {
  if (continuationPrompt === null || continuationPrompt.length === 0) {
    return {};
  }
  return { decision: "block", reason: continuationPrompt };
}
