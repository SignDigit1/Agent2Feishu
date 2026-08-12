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
    expect(chunks.every((chunk) => chunk.startsWith("```ts\n") && chunk.endsWith("\n```"))).toBe(true);
    expect(chunks.map((chunk) => chunk.replace(/^```ts\n|\n```$/g, "")).join("")).toBe("x".repeat(200));
  });

  it("exactly reconstructs ordinary Markdown when splitting paragraphs and list items", () => {
    // Break caught: discarding or synthesizing whitespace around semantic Markdown boundaries.
    const markdown = "  leading\n\n- first\n- second\n\ntrailing space \n";

    expect(splitMarkdownByBudget(markdown, 11).join("")).toBe(markdown);
  });

  it("recognizes fences whose info string contains the opposite fence marker", () => {
    // Break caught: treating a valid fence as normal text when its info string contains the other marker character.
    const markdown = "~~~language`variant\n" + "x".repeat(80) + "\n~~~";
    const chunks = splitMarkdownByBudget(markdown, 40);

    expect(chunks).toHaveLength(5);
    expect(chunks.every((chunk) => (chunk.match(/~~~/g) ?? []).length === 2)).toBe(true);
  });

  it("does not treat a four-space-indented fence as a closing fence", () => {
    // Break caught: closing a fenced block on an indented code line and splitting its remaining body as prose.
    const markdown = "```ts\n" + "x".repeat(45) + "\n    ```\n" + "y".repeat(45) + "\n```";
    const chunks = splitMarkdownByBudget(markdown, 40);

    expect(chunks.every((chunk) => chunk.startsWith("```ts\n") && chunk.endsWith("\n```"))).toBe(true);
    expect(chunks.map((chunk) => chunk.replace(/^```ts\n|\n```$/g, "")).join("")).toContain(`\n    \`\`\`\n${"y".repeat(45)}`);
  });
});
