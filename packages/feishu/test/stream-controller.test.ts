import { Buffer } from "node:buffer";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CardKitFallbackError,
  ReplyStream,
  createOfficialReplyTransport,
  type ReplyTransport,
  type ReplyTransportRequest,
  type ReplyTransportResponse,
} from "../src/cards/stream-controller.js";

const TRANSPORT_BUDGET = 30_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class FakeTransport implements ReplyTransport {
  readonly requests: ReplyTransportRequest[] = [];
  readonly completions: number[] = [];
  onRequest?: (request: ReplyTransportRequest) => Promise<ReplyTransportResponse> | ReplyTransportResponse;
  #nextCard = 1;
  #nextMessage = 1;

  async request(request: ReplyTransportRequest): Promise<ReplyTransportResponse> {
    this.requests.push(structuredClone(request));
    if (this.onRequest !== undefined) return this.onRequest(request);
    if (request.operation === "card.create") return { cardId: `card-${this.#nextCard++}` };
    if (request.operation === "message.reply") return { messageId: `message-${this.#nextMessage++}` };
    return {};
  }

  sequences(): number[] {
    return this.requests.flatMap((request) => {
      if (
        request.operation !== "card.update" &&
        request.operation !== "cardElement.content" &&
        request.operation !== "card.settings"
      ) {
        return [];
      }
      return [request.envelope.data.sequence];
    });
  }

  lastBody(): string {
    const request = this.requests.findLast(
      (candidate) => candidate.operation === "cardElement.content" || candidate.operation === "card.update",
    );
    if (request?.operation === "cardElement.content") return request.envelope.data.content;
    if (request?.operation === "card.update") {
      return JSON.parse(request.envelope.data.card.data).body.elements[0].content as string;
    }
    return "";
  }
}

function cardFromWrite(request: ReplyTransportRequest): Record<string, any> | null {
  if (request.operation === "card.create") return JSON.parse(request.envelope.data.data) as Record<string, any>;
  if (request.operation === "card.update") return JSON.parse(request.envelope.data.card.data) as Record<string, any>;
  return null;
}

function postMarkdown(request: ReplyTransportRequest): string | null {
  if (request.operation !== "message.reply" || request.envelope.data.msg_type !== "post") return null;
  const post = JSON.parse(request.envelope.data.content) as any;
  return post.zh_cn.content[0][0].text as string;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ReplyStream", () => {
  it("coalesces appended deltas to two updates per second and finalizes with a monotonic sequence", async () => {
    // Break caught: each token sends independently, sequences repeat, or the terminal cursor remains enabled.
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.start();

    await stream.append("A");
    await stream.append("B");
    await vi.advanceTimersByTimeAsync(499);
    expect(transport.sequences()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.sequences()).toEqual([1]);
    expect(transport.lastBody()).toContain("AB");

    await stream.finish();

    expect(transport.sequences()).toEqual([1, 2, 3]);
    const settings = transport.requests.findLast((request) => request.operation === "card.settings");
    expect(settings?.operation).toBe("card.settings");
    if (settings?.operation === "card.settings") {
      expect(JSON.parse(settings.envelope.data.settings)).toEqual({
        config: { streaming_mode: false, summary: { content: "AB" } },
      });
    }
    expect(transport.requests.filter((request) => request.operation === "message.reply")[0]).toMatchInlineSnapshot(`
      {
        "envelope": {
          "data": {
            "content": "{\"type\":\"card\",\"data\":{\"card_id\":\"card-1\"}}",
            "msg_type": "interactive",
            "reply_in_thread": false,
          },
          "path": {
            "message_id": "om-source",
          },
        },
        "operation": "message.reply",
      }
    `);
  });

  it("serializes delayed updates so an older async completion cannot overwrite newer content", async () => {
    // Break caught: a slower sequence 1 completes after sequence 2 and restores stale body content.
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const firstUpdate = deferred<ReplyTransportResponse>();
    transport.onRequest = async (request) => {
      if (request.operation === "card.create") return { cardId: "card-1" };
      if (request.operation === "message.reply") return { messageId: "message-1" };
      if (request.operation === "cardElement.content" && request.envelope.data.sequence === 1) {
        const result = await firstUpdate.promise;
        transport.completions.push(1);
        return result;
      }
      if (request.operation === "cardElement.content") transport.completions.push(request.envelope.data.sequence);
      return {};
    };
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.start();
    await stream.append("A");
    vi.advanceTimersByTime(500);
    await Promise.resolve();
    await Promise.resolve();

    await stream.append("B");
    vi.advanceTimersByTime(500);
    await Promise.resolve();
    expect(transport.sequences()).toEqual([1]);

    firstUpdate.resolve({});
    await vi.runAllTimersAsync();
    await stream.finish();

    expect(transport.sequences()).toEqual([1, 2, 3, 4]);
    expect(transport.completions).toEqual([1, 2]);
    expect(transport.lastBody()).toBe("AB");
  });

  it("splits the serialized CardKit envelopes below 30 KB without breaking code fences", async () => {
    // Break caught: sizing raw Markdown misses nested JSON escaping and sends an oversized or syntactically broken card.
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.start();
    const markdown = `\`\`\`ts\n${'const value = "\\\\quoted";\n'.repeat(2_400)}\`\`\`\n\nDone.`;
    await stream.append(markdown);
    await vi.advanceTimersByTimeAsync(500);
    await stream.finish();

    for (const request of transport.requests) {
      expect(Buffer.byteLength(JSON.stringify(request.envelope))).toBeLessThanOrEqual(TRANSPORT_BUDGET);
    }
    const titledCards = new Map<string, Record<string, any>>();
    for (const request of transport.requests) {
      const card = cardFromWrite(request);
      if (card !== null && /^Codex 回复 \d+\/\d+$/.test(card.header.title.content)) {
        titledCards.set(card.header.title.content, card);
      }
    }
    expect([...titledCards.keys()]).toEqual([
      "Codex 回复 1/4",
      "Codex 回复 2/4",
      "Codex 回复 3/4",
      "Codex 回复 4/4",
    ]);
    for (const card of titledCards.values()) {
      const body = card.body.elements[0].content as string;
      expect(body.startsWith("```ts\n")).toBe(true);
      expect(body.match(/```/gu)).toHaveLength(2);
    }
  });

  it("budgets content updates with the actual card ID before sending", async () => {
    // Break caught: a nominal card-ID allowance passes planning but the actual serialized content envelope exceeds 30 KB.
    vi.useFakeTimers();
    const transport = new FakeTransport();
    let cardNumber = 0;
    transport.onRequest = (request) => {
      if (request.operation === "card.create") {
        cardNumber += 1;
        return { cardId: `card-${cardNumber}-${"x".repeat(cardNumber === 1 ? 1_000 : 28_000)}` };
      }
      if (request.operation === "message.reply") return { messageId: "message-1" };
      return {};
    };
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.start();
    await stream.append("x".repeat(50_000));

    await vi.advanceTimersByTimeAsync(500);
    await stream.finish();

    expect(transport.requests.some((request) => request.operation === "card.update" && request.envelope.data.card.data.includes("Codex 回复 1/"))).toBe(true);
    expect(transport.requests.some((request) => request.operation === "card.create" && request.envelope.data.data.includes("Codex 回复 2/"))).toBe(true);
    for (const request of transport.requests) {
      expect(Buffer.byteLength(JSON.stringify(request.envelope))).toBeLessThanOrEqual(TRANSPORT_BUDGET);
    }
  });

  it.each(["schema", "permission", "unsupported-client"] as const)(
    "falls back to post Markdown on a CardKit %s error while referencing the same source message",
    async (reason) => {
      // Break caught: a known CardKit incompatibility drops the reply or sends an unthreaded plain message.
      const transport = new FakeTransport();
      transport.onRequest = (request) => {
        if (request.operation === "card.create") throw new CardKitFallbackError(reason, `${reason} rejected`);
        if (request.operation === "message.reply") return { messageId: "message-post" };
        return {};
      };
      const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
      await stream.start();
      await stream.append(`## Result\n\n${"paragraph.\n\n".repeat(4_000)}`);
      await stream.finish();

      const posts = transport.requests.filter(
        (request) => request.operation === "message.reply" && request.envelope.data.msg_type === "post",
      );
      expect(posts.length).toBeGreaterThan(1);
      for (const post of posts) {
        expect(post.envelope.path.message_id).toBe("om-source");
        expect(Buffer.byteLength(JSON.stringify(post.envelope))).toBeLessThanOrEqual(TRANSPORT_BUDGET);
        expect(postMarkdown(post)).not.toBeNull();
      }
    },
  );

  it("renders status changes and fail as ordered terminal card updates", async () => {
    // Break caught: approval/failure state changes race with body updates or fail leaves streaming_mode enabled.
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.start();
    await stream.setStatus("waiting-approval", { step: "等待确认" });
    await stream.fail();

    const cards = transport.requests
      .filter((request) => request.operation === "card.update")
      .map((request) => JSON.parse(request.envelope.data.card.data) as Record<string, any>);
    expect(cards.map((card) => card.header.template)).toEqual(["orange", "red"]);
    expect(cards.at(-1)?.config.streaming_mode).toBe(false);
    expect(transport.sequences()).toEqual([1, 2, 3]);
  });
});

describe("createOfficialReplyTransport", () => {
  it("maps the narrow transport requests to the installed SDK methods", async () => {
    // Break caught: CardKit or reply envelopes are reshaped instead of being passed to the verified SDK signatures.
    const create = vi.fn(async () => ({ code: 0, data: { card_id: "card-sdk" } }));
    const update = vi.fn(async () => ({ code: 0, data: {} }));
    const content = vi.fn(async () => ({ code: 0, data: {} }));
    const settings = vi.fn(async () => ({ code: 0, data: {} }));
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "message-sdk" } }));
    const transport = createOfficialReplyTransport({
      cardkit: { v1: { card: { create, update, settings }, cardElement: { content } } },
      im: { v1: { message: { reply } } },
    } as never);
    const envelope = { data: { type: "card_json", data: "{\"schema\":\"2.0\"}" } } as const;

    await expect(transport.request({ operation: "card.create", envelope })).resolves.toEqual({ cardId: "card-sdk" });
    expect(create).toHaveBeenCalledWith(envelope);

    const replyEnvelope = {
      path: { message_id: "om-source" },
      data: { msg_type: "interactive", content: "{}", reply_in_thread: false },
    } as const;
    await expect(transport.request({ operation: "message.reply", envelope: replyEnvelope })).resolves.toEqual({
      messageId: "message-sdk",
    });
    expect(reply).toHaveBeenCalledWith(replyEnvelope);
  });
});
