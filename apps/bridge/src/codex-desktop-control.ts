import type { CodexAppServer } from "@codex-feishu/codex/app-server";
import { JsonRpcError } from "@codex-feishu/codex/json-rpc-client";
import type { DesktopIpcDeliveryRequest, DesktopIpcDeliveryResult, DesktopIpcInterruptResult } from "./codex-desktop-ipc.js";

type ControlServer = Pick<CodexAppServer, "isSharedConnection" | "resumeThread" | "steerTurn" | "interruptTurn" | "onNotification">;

/** Queue is a deliberate next-turn input; steer is a distinct same-turn action. */
export class CodexDesktopControlDelivery {
  readonly usesThreadQueue = true;

  constructor(private readonly options: {
    codex: ControlServer;
    queue: { send(input: DesktopIpcDeliveryRequest): Promise<DesktopIpcDeliveryResult> };
    inputMode(threadId: string): "queue" | "steer";
    report(input: DesktopIpcDeliveryRequest, message: string): Promise<void>;
    warn?(message: string): void;
  }) {}

  async #activeTurn(threadId: string): Promise<string | null> {
    if (!this.options.codex.isSharedConnection) return null;
    const response = await this.options.codex.resumeThread({ threadId, excludeTurns: true,
      initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "summary" } });
    if (response.thread.id !== threadId || response.thread.status.type !== "active") return null;
    return response.initialTurnsPage?.data.find(turn => turn.status === "inProgress")?.id ?? null;
  }

  async #report(input: DesktopIpcDeliveryRequest, message: string): Promise<void> {
    try { await this.options.report(input, message); }
    catch { this.options.warn?.("Unable to show the Codex input control result in Feishu"); }
  }

  async send(input: DesktopIpcDeliveryRequest): Promise<DesktopIpcDeliveryResult> {
    if (this.options.inputMode(input.threadId) === "queue") return this.options.queue.send(input);
    let turnId: string | null;
    try { turnId = await this.#activeTurn(input.threadId); }
    catch { turnId = null; }
    if (turnId === null) {
      await this.#report(input, "直接引导未发送：当前没有可控制的运行中回合。未自动改成排队；请在任务设置中切换为“排队”后重新发送。");
      return { status: "rejected", reason: "no_active_shared_turn" };
    }
    try {
      const response = await this.options.codex.steerTurn({ threadId: input.threadId, expectedTurnId: turnId,
        clientUserMessageId: input.clientUserMessageId,
        input: [{ type: "text", text: input.text, text_elements: [] }] });
      if (response.turnId !== turnId) throw Error("Unexpected steering turn acknowledgement");
    } catch (error) {
      if (error instanceof JsonRpcError) {
        await this.#report(input, "直接引导被 Codex 拒绝，当前回合可能已结束或变更。未自动改成排队。");
        return { status: "rejected", reason: "steer_rejected" };
      }
      await this.#report(input, "直接引导的结果未能确认，未自动重发或改成排队。请先检查当前任务，避免重复执行。");
      return { status: "ambiguous" };
    }
    await this.#report(input, "已将补充输入直接发送给当前运行中的回合，未排队。");
    return { status: "steered", turnId };
  }

  async interrupt(threadId: string, expectedTurnId: string): Promise<DesktopIpcInterruptResult> {
    let active: string | null;
    try { active = await this.#activeTurn(threadId); }
    catch { return { status: "retryable" }; }
    if (active !== expectedTurnId) return { status: "stale" };
    // A successful RPC only acknowledges the request. Wait for the matching
    // completion event before claiming the desktop actually stopped.
    let finish!: (value: boolean) => void;
    const completed = new Promise<boolean>(resolve => { finish = resolve; });
    const unsubscribe = this.options.codex.onNotification(event => {
      if (event.method === "turn/completed" && event.params.threadId === threadId && event.params.turn.id === expectedTurnId) {
        finish(event.params.turn.status === "interrupted");
      }
    });
    const timer = setTimeout(() => finish(false), 10000);
    try {
      await this.options.codex.interruptTurn(threadId, expectedTurnId);
      return await completed ? { status: "interrupted", turnId: expectedTurnId } : { status: "ambiguous" };
    } catch (error) {
      return { status: error instanceof JsonRpcError ? "stale" : "ambiguous" };
    } finally { clearTimeout(timer); unsubscribe(); }
  }
}
