import { randomUUID } from "node:crypto";
import net from "node:net";

export interface SidecarSendMessageInput {
  socketPath: string;
  conversationId: string;
  promptText: string;
  timeoutMs?: number;
}

const DEFAULT_SIDECAR_TIMEOUT_MS = 16_000;

/**
 * Calls the Antigravity-managed `feishu-agentapi` plugin sidecar over its local
 * Unix domain socket to deliver a message directly to an existing desktop
 * conversation via the official `agentapi send-message` CLI.
 */
export function sendMessageViaSidecar(input: SidecarSendMessageInput): Promise<{ turnId: string }> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_SIDECAR_TIMEOUT_MS;
  return new Promise<{ turnId: string }>((resolve, reject) => {
    let settled = false;
    let buffer = "";
    const socket = net.createConnection(input.socketPath);

    const finish = (error: Error | null, result?: { turnId: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result!);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Antigravity sidecar timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    socket.on("connect", () => {
      const payload = JSON.stringify({
        type: "send-message",
        conversationId: input.conversationId,
        prompt: input.promptText,
      });
      socket.write(`${payload}\n`);
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) return;
      const line = buffer.slice(0, newlineIndex);
      try {
        const parsed = JSON.parse(line) as { ok?: boolean; error?: string };
        if (parsed.ok) {
          finish(null, { turnId: `ag-sidecar-${input.conversationId}-${randomUUID().slice(0, 8)}` });
        } else {
          finish(new Error(parsed.error || "Antigravity sidecar send-message failed"));
        }
      } catch {
        finish(new Error("Antigravity sidecar returned invalid JSON"));
      }
    });

    socket.on("error", (error) => finish(error));
    socket.on("end", () => {
      if (!settled) {
        finish(new Error("Antigravity sidecar closed connection without a response"));
      }
    });
  });
}
