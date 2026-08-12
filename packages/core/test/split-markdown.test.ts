import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import { splitMarkdownByBudget } from "../src/split-markdown.js";

describe("splitMarkdownByBudget", () => {
  it("keeps every chunk within the byte budget when a fenced block is oversized", () => {
    // Break caught: emitting a transport payload larger than the configured limit.
    const chunks = splitMarkdownByBudget("```ts\n" + "x".repeat(200) + "\n```\n\nDone", 180);

    expect(chunks.join("\n\n")).toContain("```ts");
    expect(chunks.every((chunk) => Buffer.byteLength(chunk) <= 180)).toBe(true);
  });

  it("reopens and closes a fenced block around each split code fragment", () => {
    // Break caught: splitting fenced code into invalid Markdown with an unclosed fence.
    const chunks = splitMarkdownByBudget("```ts\n" + "x".repeat(200) + "\n```", 180);

    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => (chunk.match(/```/g) ?? []).length === 2)).toBe(true);
    expect(chunks.map((chunk) => chunk.replace(/^```ts\n|\n```$/g, "")).join("")).toBe("x".repeat(200));
  });
});
