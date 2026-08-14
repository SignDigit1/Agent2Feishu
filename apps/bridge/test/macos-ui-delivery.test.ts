import { expect, it, vi } from "vitest";

import { MacOsUiDelivery, uiDeliveryInvocation } from "../src/macos-ui-delivery.js";

it("keeps UI input out of argv and maps strict helper results", async () => {
  const invocation = uiDeliveryInvocation("/support/bin/codex-feishu-ui-send", { threadId: "thr-1", text: "private prompt" });
  expect(invocation.arguments).toEqual([]);
  expect(invocation.stdin).toBe('{"threadId":"thr-1","text":"private prompt"}');

  const invoke = vi.fn(async () => ({ exitCode: 0, stdout: '{"status":"sent","reason":"sent"}' }));
  const delivery = new MacOsUiDelivery({ executablePath: "/support/bin/codex-feishu-ui-send", invoke });
  await expect(delivery.send({ threadId: "thr-1", text: "private prompt" })).resolves.toBe("sent");
});

it("fails closed for malformed and ambiguous helper outcomes", async () => {
  const malformed = new MacOsUiDelivery({ executablePath: "/helper", invoke: async () => ({ exitCode: 0, stdout: "oops" }) });
  await expect(malformed.send({ threadId: "thr", text: "x" })).resolves.toBe("retryable");
  const ambiguous = new MacOsUiDelivery({ executablePath: "/helper", invoke: async () => ({ exitCode: 0, stdout: '{"status":"ambiguous","reason":"send_confirmation_failed"}' }) });
  await expect(ambiguous.send({ threadId: "thr", text: "x" })).resolves.toBe("ambiguous");
});
