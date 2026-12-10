export type AccessMode = "read-only" | "workspace-write" | "full-access";

export type ReplyState = "queued" | "waiting-result" | "processing" | "waiting-approval" | "completed" | "failed" | "interrupted";

export interface HookEnvelope {
  sessionId: string;
  turnId: string | null;
  event: "SessionStart" | "UserPromptSubmit" | "PostToolUse" | "Stop" | "SessionEnd";
  cwd: string;
  model: string | null;
  prompt: string | null;
  toolName?: string | null;
  hookId?: string | null;
  hookTimestamp?: number | null;
  lastAssistantMessage: string | null;
  stopHookActive: boolean;
}

export interface InboundFeishuAttachment {
  fileKey: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number | null;
}

export interface InboundFeishuMessage {
  eventId: string;
  messageId: string;
  chatId: string;
  senderOpenId: string;
  text: string;
  mentionedBot: boolean;
  createdAt: number;
  attachments: InboundFeishuAttachment[];
  /** Resolved after durable receipt so quotation lookup cannot delay acknowledgement. */
  parentMessageId?: string;
}
