import { z } from "zod";

export const MAX_IPC_LINE_BYTES = 1024 * 1024;

export const hookEnvelopeSchema = z
  .object({
    sessionId: z.string().min(1),
    turnId: z.string().min(1).nullable(),
    event: z.enum(["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]),
    cwd: z.string().min(1),
    model: z.string().min(1).nullable(),
    prompt: z.string().nullable(),
    toolName: z.string().min(1).nullable().optional(),
    hookId: z.string().min(1).nullable().optional(),
    hookTimestamp: z.number().finite().nullable().optional(),
    lastAssistantMessage: z.string().nullable(),
    stopHookActive: z.boolean(),
  })
  .strict();

export const hookIpcRequestSchema = z
  .object({
    nonce: z.string().min(1).max(1024),
    type: z.literal("hook"),
    payload: hookEnvelopeSchema,
  })
  .strict();

export const hookIpcResponseSchema = z
  .object({
    continuationPrompt: z.string().nullable(),
  })
  .strict();

export type HookIpcRequest = z.infer<typeof hookIpcRequestSchema>;
export type HookIpcResponse = z.infer<typeof hookIpcResponseSchema>;
