import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CodexAppServer } from "@codex-feishu/codex/app-server";
import { JsonRpcWriteDeterministicError } from "@codex-feishu/codex/json-rpc-client";
import type { DesktopIpcDeliveryRequest, DesktopIpcDeliveryResult } from "./codex-desktop-ipc.js";

const executeFile = promisify(execFile);

/** Queue on the shared store, then let the desktop's own writer resume it.
 * Never resume/start this conversation on the bridge's App Server connection. */
export class CodexDesktopQueueDelivery {
  readonly usesThreadQueue = true;

  constructor(private readonly options: {
    codex: Pick<CodexAppServer, "addToThreadQueue">;
    wakeThread?(threadId: string): Promise<void>;
    onQueued?(input: DesktopIpcDeliveryRequest): Promise<void>;
    warn?(message: string): void;
  }) {}

  async send(input: DesktopIpcDeliveryRequest): Promise<DesktopIpcDeliveryResult> {
    try {
      const response = await this.options.codex.addToThreadQueue({
        threadId: input.threadId,
        input: [{ type: "text", text: input.text, text_elements: [] }],
        clientUserMessageId: input.clientUserMessageId,
      });
      if (!response?.queuedSubmission?.id || response.queuedSubmission.clientUserMessageId !== input.clientUserMessageId) {
        return { status: "ambiguous" };
      }
    } catch (error) {
      // A lost response may hide an already committed queue entry. Do not
      // enqueue again: clientUserMessageId alone is not a retry guarantee.
      return { status: error instanceof JsonRpcWriteDeterministicError ? "retryable" : "ambiguous" };
    }
    try {
      // Persist/render the placeholder before waking the desktop. The caller
      // marks the input issued only after this step, so turn binding can adopt it.
      await this.options.onQueued?.(input);
    } catch {
      this.options.warn?.("Codex input is queued, but its queued card could not be shown");
    }
    try {
      await (this.options.wakeThread ?? wakeDesktopThread)(input.threadId);
    } catch {
      // The input is already durably queued. A failed OS wake must not cause
      // the caller to enqueue a second copy or run it on a different writer.
      this.options.warn?.("Codex input is queued, but the desktop wake request failed");
    }
    return { status: "accepted" };
  }
}

export async function wakeDesktopThread(threadId: string): Promise<void> {
  await executeFile("/usr/bin/open", ["-g", "-b", "com.openai.codex", `codex://threads/wake/${encodeURIComponent(threadId)}`], {
    timeout: 10_000,
  });
}
