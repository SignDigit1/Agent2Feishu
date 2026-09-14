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
    if (request.operation === "message.create") return { messageId: `message-${this.#nextMessage++}` };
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

function fencedBody(chunks: string[], opener: string, closer: string): string {
  return chunks
    .map((chunk) => {
      expect(chunk.startsWith(opener)).toBe(true);
      expect(chunk.endsWith(closer)).toBe(true);
      expect(chunk.match(/~~~/gu)).toHaveLength(2);
      return chunk.slice(opener.length, -closer.length);
    })
    .join("");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ReplyStream", () => {
  it("adds the exact running turn stop action and removes it on completion", async () => {
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });

    await stream.setStopTurnId("turn-feishu-1");
    await stream.append("处理中");
    const processing = transport.requests.map(cardFromWrite).filter((card) => card !== null).at(-1);
    expect(JSON.stringify(processing)).toContain('"turnId":"turn-feishu-1"');
    expect(JSON.stringify(processing)).toContain("停止任务");

    await stream.finish();
    const completed = transport.requests.map(cardFromWrite).filter((card) => card !== null).at(-1);
    expect(JSON.stringify(completed)).not.toContain("停止任务");
  });

  it("adds the selected owner mention only when the stream finishes", async () => {
    // Break caught: the processing card mentions early or finish cannot add a user-selected notification.
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });

    await stream.start();
    const initial = transport.requests.find((request) => request.operation === "card.create");
    expect(JSON.stringify(initial)).not.toContain("ou-owner");

    await stream.append("Final reply");
    await stream.finish({ mentionOpenId: "ou-owner" });

    const finalCards = transport.requests.map(cardFromWrite).filter((card) => card !== null);
    expect(finalCards.at(-1)?.body.elements[0].content).toBe('<at id="ou-owner"></at>\nFinal reply');
  });

  it("degrades Markdown images to text before sending CardKit content", async () => {
    // Break caught: Feishu interprets a local image path as an image key and
    // rejects the terminal card with business error 200570.
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });

    await stream.append("设备：![Apple](/Users/alice/assets/apple.svg)\n\n完成。");
    await stream.finish();

    expect(transport.lastBody()).toContain("设备：[图片：Apple]");
    expect(transport.lastBody()).not.toContain("![Apple]");
    expect(transport.lastBody()).not.toContain("apple.svg");
  });

  it("finishes a recovered card with a full update instead of expired streaming content", async () => {
    // Break caught: an old processing card rejects cardElement.content with
    // 200850 before the terminal full-card update gets a chance to close it.
    const transport = new FakeTransport();
    transport.onRequest = (request) => {
      if (request.operation === "cardElement.content") throw new Error("card streaming timeout (200850)");
      return {};
    };
    const stream = new ReplyStream({
      transport,
      sourceMessageId: "om-source",
      existingCards: [{ cardId: "card-old", messageId: "om-reply" }],
    });

    await stream.append("Recovered final reply");
    await stream.finish();

    expect(transport.requests.some((request) => request.operation === "cardElement.content")).toBe(false);
    const terminal = transport.requests
      .filter((request) => request.operation === "card.update")
      .map(cardFromWrite)
      .at(-1);
    expect(terminal?.header.template).toBe("green");
    expect(terminal?.body.elements[0].content).toBe("Recovered final reply");
  });

  it("posts a standalone interactive card with a stable UUID when no source message exists", async () => {
    const transport = new FakeTransport();
    const stream = new ReplyStream({
      transport,
      sourceMessageId: null,
      chatId: "oc-1",
      replyUuid: "reply-key",
    });

    await stream.append("Standalone reply");
    await stream.finish();

    const created = transport.requests.filter(
      (request) => request.operation === "message.create" && request.envelope.data.msg_type === "interactive",
    );
    expect(created).toHaveLength(1);
    expect(created[0]).toEqual({
      operation: "message.create",
      envelope: {
        data: {
          receive_id: "oc-1",
          msg_type: "interactive",
          content: JSON.stringify({ type: "card", data: { card_id: "card-1" } }),
          uuid: expect.stringMatching(/^[a-f0-9]{50}$/u),
        },
        params: { receive_id_type: "chat_id" },
      },
    });
    expect(transport.requests.some((request) => request.operation === "message.reply")).toBe(false);
  });

  it("falls back to a standalone post with a stable UUID when CardKit is unavailable", async () => {
    const transport = new FakeTransport();
    transport.onRequest = (request) => {
      if (request.operation === "card.create") throw new CardKitFallbackError("permission", "permission rejected");
      if (request.operation === "message.create") return { messageId: "om-post" };
      return {};
    };
    const stream = new ReplyStream({
      transport,
      sourceMessageId: null,
      chatId: "oc-1",
      replyUuid: "reply-key",
    });

    await stream.append("Standalone fallback");
    await stream.finish();

    const posts = transport.requests.filter(
      (request) => request.operation === "message.create" && request.envelope.data.msg_type === "post",
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]?.envelope).toEqual({
      data: {
        receive_id: "oc-1",
        msg_type: "post",
        content: expect.stringContaining("Standalone fallback"),
        uuid: expect.stringMatching(/^[a-f0-9]{50}$/u),
      },
      params: { receive_id_type: "chat_id" },
    });
    expect(transport.requests.some((request) => request.operation === "message.reply")).toBe(false);
  });

  it("recovers a persisted visible card instead of creating an orphan after a local completion crash", async () => {
    const transport = new FakeTransport();
    const stream = new ReplyStream({
      transport,
      sourceMessageId: "om-source",
      replyUuid: "reply-key",
      existingCards: [{ cardId: "card-visible", messageId: "om-visible" }],
    });

    await stream.append("Recovered reply");
    await stream.finish();

    expect(transport.requests.filter((request) => request.operation === "card.create" || request.operation === "message.reply")).toEqual([]);
    expect(transport.requests.some((request) => request.operation === "card.update" && request.envelope.path.card_id === "card-visible")).toBe(true);
  });

  it("uses a distinct deterministic reply UUID for each visible chunk", async () => {
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source", replyUuid: "reply-key" });

    await stream.append("x".repeat(70_000));
    await stream.finish();

    const uuids = transport.requests
      .filter((request): request is Extract<ReplyTransportRequest, { operation: "message.reply" }> => request.operation === "message.reply")
      .map((request) => request.envelope.data.uuid);
    expect(uuids.length).toBeGreaterThan(1);
    expect(new Set(uuids).size).toBe(uuids.length);
  });

  it.each(["schema", "permission", "unsupported-client"] as const)(
    "uses a different fallback UUID after a visible interactive reply when CardKit %s updates fail",
    async (reason) => {
      const transport = new FakeTransport();
      transport.onRequest = (request) => {
        if (request.operation === "card.update") throw new CardKitFallbackError(reason, `${reason} rejected`);
        if (request.operation === "card.create") return { cardId: "card-visible" };
        if (request.operation === "message.reply") return { messageId: "om-visible" };
        return {};
      };
      const stream = new ReplyStream({ transport, sourceMessageId: "om-source", replyUuid: "configured-reply-key" });

      await stream.start();
      await stream.append("visible interactive reply");
      await stream.finish();

      const replies = transport.requests.filter(
        (request): request is Extract<ReplyTransportRequest, { operation: "message.reply" }> => request.operation === "message.reply",
      );
      const interactive = replies.find((request) => request.envelope.data.msg_type === "interactive");
      const fallback = replies.filter((request) => request.envelope.data.msg_type === "post");
      expect(interactive?.envelope.data.uuid).toMatch(/^[a-f0-9]{50}$/u);
      expect(fallback).toHaveLength(1);
      expect(fallback[0]?.envelope.data.uuid).not.toBe(interactive?.envelope.data.uuid);
      for (const request of transport.requests) {
        expect(Buffer.byteLength(JSON.stringify(request.envelope))).toBeLessThanOrEqual(TRANSPORT_BUDGET);
      }
    },
  );

  it("uses unique fallback UUIDs per post chunk without colliding with an already visible interactive reply", async () => {
    const transport = new FakeTransport();
    transport.onRequest = (request) => {
      if (request.operation === "card.update") throw new CardKitFallbackError("schema", "schema rejected");
      if (request.operation === "card.create") return { cardId: "card-visible" };
      if (request.operation === "message.reply") return { messageId: "om-visible" };
      return {};
    };
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source", replyUuid: "configured-reply-key" });

    await stream.append("x".repeat(70_000));
    await stream.finish();

    const replies = transport.requests.filter(
      (request): request is Extract<ReplyTransportRequest, { operation: "message.reply" }> => request.operation === "message.reply",
    );
    const interactive = replies.find((request) => request.envelope.data.msg_type === "interactive");
    const fallback = replies.filter((request) => request.envelope.data.msg_type === "post");
    const fallbackUuids = fallback.map((request) => request.envelope.data.uuid);
    expect(fallback.length).toBeGreaterThan(1);
    expect(new Set(fallbackUuids).size).toBe(fallbackUuids.length);
    expect(fallbackUuids).not.toContain(interactive?.envelope.data.uuid);
    for (const request of transport.requests) {
      expect(Buffer.byteLength(JSON.stringify(request.envelope))).toBeLessThanOrEqual(TRANSPORT_BUDGET);
    }
  });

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

    const terminal = stream.finish();
    await vi.runAllTimersAsync();
    await terminal;

    expect(transport.sequences()).toEqual([1, 2]);
    expect(transport.requests.filter((request) => request.operation === "card.settings")).toHaveLength(0);
    const terminalCard = transport.requests
      .filter((request) => request.operation === "card.update")
      .map((request) => JSON.parse(request.envelope.data.card.data) as Record<string, any>)
      .at(-1);
    expect(terminalCard?.config).toMatchObject({
      streaming_mode: false,
      summary: { content: "AB" },
    });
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
    const terminal = stream.finish();
    await vi.runAllTimersAsync();
    await terminal;

    expect(transport.sequences()).toEqual([1, 2, 3]);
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
    const terminal = stream.finish();
    await vi.runAllTimersAsync();
    await terminal;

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

  it("balances an oversized unclosed fence in every card and post chunk without losing its content", async () => {
    // Break caught: an unfinished streaming fence is split as plain text, leaving continuation cards/posts outside code.
    vi.useFakeTimers();
    const code = "const unfinished = true;\n".repeat(2_500);
    const markdown = `~~~ts\n${code}`;

    const cardTransport = new FakeTransport();
    const cardStream = new ReplyStream({ transport: cardTransport, sourceMessageId: "om-source" });
    await cardStream.start();
    await cardStream.append(markdown);
    const cardTerminal = cardStream.finish();
    await vi.runAllTimersAsync();
    await cardTerminal;
    const latestCards = new Map<string, Record<string, any>>();
    for (const request of cardTransport.requests) {
      const card = cardFromWrite(request);
      if (card !== null && /^Codex 回复 \d+\/\d+$/.test(card.header.title.content)) {
        latestCards.set(card.header.title.content, card);
      }
    }
    const cardChunks = [...latestCards.values()].map((card) => card.body.elements[0].content as string);
    expect(cardChunks.length).toBeGreaterThan(1);
    expect(fencedBody(cardChunks, "~~~ts\n", "\n~~~")).toBe(code);

    const postTransport = new FakeTransport();
    postTransport.onRequest = (request) => {
      if (request.operation === "card.create") throw new CardKitFallbackError("schema", "invalid schema");
      if (request.operation === "message.reply") return { messageId: "message-post" };
      return {};
    };
    const postStream = new ReplyStream({ transport: postTransport, sourceMessageId: "om-source" });
    await postStream.start();
    await postStream.append(markdown);
    const postTerminal = postStream.finish();
    await vi.runAllTimersAsync();
    await postTerminal;
    const postChunks = postTransport.requests
      .map(postMarkdown)
      .filter((chunk): chunk is string => chunk !== null);
    expect(postChunks.length).toBeGreaterThan(1);
    expect(fencedBody(postChunks, "~~~ts\n", "\n~~~")).toBe(code);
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
    const terminal = stream.finish();
    await vi.runAllTimersAsync();
    await terminal;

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
    expect(transport.sequences()).toEqual([1, 2]);
  });

  it("terminates with diagnostic details while redacting only secrets", async () => {
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.start();
    await stream.terminate("failed", "[ERROR] /Users/alice/project/test.log\napi_key=secret-value");

    const terminal = transport.requests
      .filter((request) => request.operation === "card.update")
      .map((request) => JSON.parse(request.envelope.data.card.data) as Record<string, any>)
      .at(-1);
    const serialized = JSON.stringify(terminal);
    expect(serialized).toContain("[ERROR] /Users/alice/project/test.log");
    expect(serialized).toContain("api_key=[REDACTED]");
    expect(terminal?.header.template).toBe("red");
  });

  it("replaces a running card with a non-actionable safety review title", async () => {
    const transport = new FakeTransport();
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.setStopTurnId("turn-review");
    await stream.start();
    await stream.terminate("failed", "审查说明：请在电脑端确认。", { title: "安全审查暂停" });
    const cards = transport.requests.map(cardFromWrite).filter((card) => card !== null);
    expect(cards.at(-1)?.header.title.content).toBe("安全审查暂停");
    expect(cards.at(-1)?.config.streaming_mode).toBe(false);
    expect(JSON.stringify(cards.at(-1))).not.toContain("停止任务");
    expect(transport.requests.filter((request) => request.operation === "message.reply")).toHaveLength(1);
  });

  it("allows exactly one terminal transition while start is pending", async () => {
    // Break caught: concurrent finish/fail both pass the pre-await guard and overwrite the terminal state.
    const transport = new FakeTransport();
    const cardCreate = deferred<ReplyTransportResponse>();
    transport.onRequest = async (request) => {
      if (request.operation === "card.create") return cardCreate.promise;
      if (request.operation === "message.reply") return { messageId: "message-1" };
      return {};
    };
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    const starting = stream.start();

    const finishing = stream.finish();
    const failing = stream.fail();
    cardCreate.resolve({ cardId: "card-1" });
    await Promise.all([starting, finishing, failing]);

    expect(transport.requests.filter((request) => request.operation === "card.settings")).toHaveLength(0);
    const terminalCards = transport.requests
      .filter((request) => request.operation === "card.update")
      .map((request) => JSON.parse(request.envelope.data.card.data) as Record<string, any>);
    expect(terminalCards).toHaveLength(1);
    expect(terminalCards[0]?.header.template).toBe("green");
  });

  it("rate-limits append, status, and terminal CardKit mutations to two per second", async () => {
    // Break caught: setStatus/finish bypass the append timer and burst card mutations at one timestamp.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const transport = new FakeTransport();
    const mutationTimes: number[] = [];
    transport.onRequest = (request) => {
      if (request.operation === "card.create") return { cardId: "card-1" };
      if (request.operation === "message.reply") return { messageId: "message-1" };
      mutationTimes.push(Date.now());
      return {};
    };
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
    await stream.start();
    await stream.append("A");
    await vi.advanceTimersByTimeAsync(500);

    const status = stream.setStatus("waiting-approval", { step: "等待确认" });
    const terminal = stream.finish();
    await vi.runAllTimersAsync();
    await Promise.all([status, terminal]);

    expect(mutationTimes.length).toBeGreaterThanOrEqual(3);
    expect(mutationTimes.slice(1).map((time, index) => time - mutationTimes[index]!)).toEqual(
      mutationTimes.slice(1).map(() => 500),
    );
    expect(transport.requests.filter((request) => request.operation === "card.settings")).toHaveLength(0);
  });

  it.each(["completed", "failed", "interrupted"] as const)(
    "makes setStatus(%s) terminal and absorbs later append",
    async (state) => {
      // Break caught: a terminal status renders streaming_mode=false but append can reopen and mutate its body afterward.
      vi.useFakeTimers();
      const transport = new FakeTransport();
      const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });
      await stream.start();
      const terminal = stream.setStatus(state);
      await vi.runAllTimersAsync();
      await terminal;
      const mutationsAtTerminal = transport.sequences().length;

      await expect(stream.append("too late")).rejects.toThrow("already finished");
      await vi.runAllTimersAsync();

      expect(transport.sequences()).toHaveLength(mutationsAtTerminal);
      expect(transport.requests.filter((request) => request.operation === "card.settings")).toHaveLength(0);
    },
  );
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

  it("falls back when Axios transport metadata wraps a CardKit schema business error", async () => {
    // Break caught: Axios ERR_BAD_REQUEST hides response.data.code/msg, so a known CardKit rejection escapes fallback.
    const create = vi.fn(async () => {
      throw Object.assign(new Error("Request failed with status code 400"), {
        isAxiosError: true,
        code: "ERR_BAD_REQUEST",
        response: { status: 400, data: { code: 230099, msg: "invalid card json schema" } },
      });
    });
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "message-post" } }));
    const transport = createOfficialReplyTransport({
      cardkit: {
        v1: {
          card: { create, update: vi.fn(), settings: vi.fn() },
          cardElement: { content: vi.fn() },
        },
      },
      im: { v1: { message: { reply } } },
    } as never);
    const stream = new ReplyStream({ transport, sourceMessageId: "om-source" });

    await stream.start();
    await stream.append("Fallback body");
    await stream.finish();

    expect(reply).toHaveBeenCalledOnce();
    expect(reply.mock.calls[0]?.[0].path.message_id).toBe("om-source");
    expect(reply.mock.calls[0]?.[0].data.msg_type).toBe("post");
  });
});
