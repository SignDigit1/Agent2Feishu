import { ReplyStream, createRetryingReplyTransport, type ReplyTransport, type ReplyTransportRequest } from "../../packages/feishu/src/cards/stream-controller.js";
import { afterEach, describe, expect, it, vi } from "vitest";

class FakeFeishu implements ReplyTransport {
  readonly attempts: ReplyTransportRequest[] = [];
  #failures = new Map<ReplyTransportRequest["operation"], unknown[]>();

  failNext(operation: ReplyTransportRequest["operation"], error: unknown): void {
    this.#failures.set(operation, [...(this.#failures.get(operation) ?? []), error]);
  }

  async request(request: ReplyTransportRequest) {
    this.attempts.push(structuredClone(request));
    const failures = this.#failures.get(request.operation) ?? [];
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    if (request.operation === "card.create") return { cardId: "card-1" };
    if (request.operation === "message.reply") return { messageId: "message-1" };
    return {};
  }

  patchAttempts(): number {
    return this.attempts.filter((attempt) => attempt.operation === "cardElement.content").length;
  }
}

afterEach(() => vi.useRealTimers());

describe("fake Feishu transport", () => {
  it("retries a rate-limited card patch with exponential backoff", async () => {
    // Break caught: dropping a streamed reply on the first transient Feishu response.
    vi.useFakeTimers();
    const fakeFeishu = new FakeFeishu();
    fakeFeishu.failNext("cardElement.content", Object.assign(new Error("rate limited"), { code: "rate_limited" }));
    const stream = new ReplyStream({
      transport: createRetryingReplyTransport(fakeFeishu, { baseDelayMs: 100, jitter: () => 0 }),
      sourceMessageId: "om-source",
    });
    await stream.start();
    await stream.append("result");
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(100);

    expect(fakeFeishu.patchAttempts()).toBe(2);
    const terminal = stream.finish();
    await vi.runAllTimersAsync();
    await terminal;
  });

  it("stops after five attempts and never retries permission errors", async () => {
    // Break caught: an unbounded retry storm or retrying a deterministic authorization failure.
    vi.useFakeTimers();
    const rateLimited = new FakeFeishu();
    for (let index = 0; index < 6; index += 1) rateLimited.failNext("cardElement.content", Object.assign(new Error("rate limited"), { code: "rate_limited" }));
    const request = {
      operation: "cardElement.content" as const,
      envelope: { path: { card_id: "card-1", element_id: "reply_body" }, data: { content: "result", sequence: 1, uuid: "attempt-1" } },
    };
    const failed = createRetryingReplyTransport(rateLimited, { baseDelayMs: 10, jitter: () => 0 }).request(request);
    const exhausted = expect(failed).rejects.toThrow("rate limited");
    await vi.runAllTimersAsync();
    await exhausted;
    expect(rateLimited.attempts.filter((attempt) => attempt.operation === "cardElement.content")).toHaveLength(5);

    const denied = new FakeFeishu();
    denied.failNext("cardElement.content", Object.assign(new Error("forbidden"), { code: "permission_denied" }));
    await expect(createRetryingReplyTransport(denied).request(request)).rejects.toThrow("forbidden");
    expect(denied.attempts.filter((attempt) => attempt.operation === "cardElement.content")).toHaveLength(1);
  });
});
