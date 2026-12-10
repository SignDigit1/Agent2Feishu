import { describe, expect, it, vi } from "vitest";
import { JsonRpcError } from "@codex-feishu/codex/json-rpc-client";
import { CodexDesktopControlDelivery } from "../src/codex-desktop-control.js";

const input = { threadId: "thr", text: "补充输入", cwd: "/repo", clientUserMessageId: "feishu:msg",
  approvalPolicy: "on-request" as const, sandboxPolicy: { type: "dangerFullAccess" as const } };
function harness(mode: "queue" | "steer" = "steer") {
  let listener: (event: any) => void = () => {};
  const codex = {
    isSharedConnection: true,
    resumeThread: vi.fn(async () => ({ thread: { id: "thr", status: { type: "active" } }, initialTurnsPage: { data: [{ id: "turn-current", status: "inProgress" }] } })),
    steerTurn: vi.fn(async () => ({ turnId: "turn-current" })),
    interruptTurn: vi.fn(async () => ({})),
    onNotification: vi.fn((callback) => { listener = callback; return vi.fn(); }),
  };
  const queue = { send: vi.fn(async () => ({ status: "accepted" as const })) };
  const report = vi.fn(async () => {});
  return { codex, queue, report, emit: (event: any) => listener(event), delivery: new CodexDesktopControlDelivery({ codex: codex as never, queue, inputMode: () => mode, report }) };
}
describe("explicit desktop input control", () => {
  it("keeps an explicit queue request on the existing queue path", async () => {
    const h = harness("queue");
    await expect(h.delivery.send(input)).resolves.toEqual({ status: "accepted" });
    expect(h.queue.send).toHaveBeenCalledExactlyOnceWith(input);
    expect(h.codex.resumeThread).not.toHaveBeenCalled();
    expect(h.codex.steerTurn).not.toHaveBeenCalled();
  });
  it("steers exactly the current turn with the source id, without queueing", async () => {
    const h = harness();
    await expect(h.delivery.send(input)).resolves.toEqual({ status: "steered", turnId: "turn-current" });
    expect(h.codex.resumeThread).toHaveBeenCalledWith({ threadId: "thr", excludeTurns: true, initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "summary" } });
    expect(h.codex.steerTurn).toHaveBeenCalledWith({ threadId: "thr", expectedTurnId: "turn-current", clientUserMessageId: "feishu:msg", input: [{ type: "text", text: "补充输入", text_elements: [] }] });
    expect(h.queue.send).not.toHaveBeenCalled();
  });
  it("rejects steering when the shared connection is unavailable", async () => {
    const h = harness(); h.codex.isSharedConnection = false;
    await expect(h.delivery.send(input)).resolves.toMatchObject({ status: "rejected" });
    expect(h.queue.send).not.toHaveBeenCalled();
    expect(h.report).toHaveBeenCalledWith(input, expect.stringContaining("未自动改成排队"));
  });
  it.each([new JsonRpcError({ code: -32600, message: "turn changed" }), new Error("connection lost")])("never downgrades or retries a failed steer: %s", async error => {
    const h = harness(); h.codex.steerTurn.mockRejectedValue(error);
    const result = await h.delivery.send(input);
    expect(result.status).toBe(error instanceof JsonRpcError ? "rejected" : "ambiguous");
    expect(h.codex.steerTurn).toHaveBeenCalledOnce(); expect(h.queue.send).not.toHaveBeenCalled();
    expect(h.report).toHaveBeenCalledOnce();
  });
  it("does not stop a later turn using a stale card", async () => {
    const h = harness();
    await expect(h.delivery.interrupt("thr", "turn-old")).resolves.toEqual({ status: "stale" });
    expect(h.codex.interruptTurn).not.toHaveBeenCalled();
  });
  it("only reports stopped after the actual matching completion notification", async () => {
    const h = harness(); let settled = false;
    const stopping = h.delivery.interrupt("thr", "turn-current").then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(h.codex.interruptTurn).toHaveBeenCalledWith("thr", "turn-current"));
    expect(settled).toBe(false);
    h.emit({ method: "turn/completed", params: { threadId: "other", turn: { id: "turn-current", status: "interrupted" } } });
    expect(settled).toBe(false);
    h.emit({ method: "turn/completed", params: { threadId: "thr", turn: { id: "turn-current", status: "interrupted" } } });
    await expect(stopping).resolves.toEqual({ status: "interrupted", turnId: "turn-current" });
  });
});
