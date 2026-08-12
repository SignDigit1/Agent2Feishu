import { describe, expect, it, vi } from "vitest";

import { createOfficialDesktopOutboundSender } from "../src/feishu-outbound.js";

describe("official desktop outbound sender", () => {
  it("uses the same SDK UUID for concurrent/recovery sends of one durable request key", async () => {
    const create = vi.fn(async () => ({ code: 0, data: { message_id: "om-1" } }));
    const sender = createOfficialDesktopOutboundSender({
      im: { v1: { message: { create } } },
      cardkit: { v1: { card: {}, cardElement: {} } },
    } as never);
    const input = { chatId: "oc-1", turnId: "turn-1", text: "Fix Bluetooth", idempotencyKey: "desktop-request:thr-1:turn-1" };

    await Promise.all([sender.sendDesktopRequest(input), sender.sendDesktopRequest(input)]);

    const [first, second] = create.mock.calls.map((call) => call[0].data.uuid);
    expect(first).toMatch(/^[a-f0-9]{50}$/u);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ receive_id: "oc-1", msg_type: "text", content: JSON.stringify({ text: "Fix Bluetooth" }) }),
      params: { receive_id_type: "chat_id" },
    }));
  });
});
