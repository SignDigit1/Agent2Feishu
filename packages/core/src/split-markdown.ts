import { Buffer } from "node:buffer";

interface FencedBlock {
  kind: "fenced";
  opener: string;
  body: string;
  closer: string;
}

interface TextBlock {
  kind: "text";
  content: string;
}

interface FenceMarker {
  character: "`" | "~";
  length: number;
}

type MarkdownBlock = FencedBlock | TextBlock;

const listItem = /^ {0,3}(?:[-+*]\s+|\d+[.)]\s+)/;

function bytes(value: string): number {
  return Buffer.byteLength(value);
}

function linesWithEndings(value: string): string[] {
  const lines = value.match(/[^\n]*(?:\n|$)/g) ?? [];
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

function lineContent(line: string): string {
  return line.endsWith("\n") ? line.slice(0, -1).replace(/\r$/, "") : line;
}

function parseOpeningFence(line: string): FenceMarker | null {
  const match = lineContent(line).match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) {
    return null;
  }

  const marker = match[1] ?? "";
  const character = marker[0];
  const info = match[2] ?? "";
  if ((character !== "`" && character !== "~") || (character === "`" && info.includes("`"))) {
    return null;
  }
  return { character, length: marker.length };
}

function isClosingFence(line: string, marker: FenceMarker): boolean {
  const escapedCharacter = marker.character === "`" ? "`" : "~";
  return new RegExp(`^ {0,3}${escapedCharacter}{${marker.length},}[ \\t]*$`).test(lineContent(line));
}

function splitByBytes(value: string, budget: number): string[] {
  if (bytes(value) <= budget) {
    return [value];
  }

  const pieces: string[] = [];
  let current = "";
  for (const character of value) {
    if (bytes(character) > budget) {
      throw new RangeError("Markdown byte budget is smaller than one character");
    }
    if (bytes(current) + bytes(character) > budget) {
      pieces.push(current);
      current = character;
    } else {
      current += character;
    }
  }
  if (current) {
    pieces.push(current);
  }
  return pieces;
}

function tokenizeText(content: string): string[] {
  const blocks: string[] = [];
  let current = "";
  let separator = "";

  const flushCurrent = () => {
    if (current) {
      blocks.push(current);
      current = "";
    }
  };

  for (const line of linesWithEndings(content)) {
    if (/^[ \t]*$/.test(lineContent(line))) {
      flushCurrent();
      separator += line;
    } else if (listItem.test(lineContent(line))) {
      flushCurrent();
      current = separator + line;
      separator = "";
    } else if (current) {
      current += line;
    } else {
      current = separator + line;
      separator = "";
    }
  }
  flushCurrent();
  if (separator) {
    blocks.push(separator);
  }
  return blocks;
}

function splitTextBlock(content: string, budget: number): string[] {
  const pieces: string[] = [];
  for (const token of tokenizeText(content)) {
    let current = "";
    for (const line of linesWithEndings(token)) {
      if (bytes(line) > budget) {
        if (current) {
          pieces.push(current);
          current = "";
        }
        pieces.push(...splitByBytes(line, budget));
        continue;
      }

      const candidate = current + line;
      if (bytes(candidate) > budget) {
        pieces.push(current);
        current = line;
      } else {
        current = candidate;
      }
    }
    if (current) {
      pieces.push(current);
    }
  }
  return pieces;
}

function splitFencedBlock(block: FencedBlock, budget: number): string[] {
  const wrapperBytes = bytes(block.opener) + bytes(block.closer);
  const contentBudget = budget - wrapperBytes;
  if (contentBudget < 0) {
    throw new RangeError("Markdown byte budget is smaller than a fenced code wrapper");
  }

  const bodyPieces = block.body ? splitByBytes(block.body, contentBudget) : [""];
  return bodyPieces.map((body) => `${block.opener}${body}${block.closer}`);
}

function tokenizeMarkdown(markdown: string): MarkdownBlock[] {
  const lines = linesWithEndings(markdown);
  const blocks: MarkdownBlock[] = [];
  let textStart = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const opener = lines[index] ?? "";
    const marker = parseOpeningFence(opener);
    if (!marker) {
      continue;
    }

    let closeIndex = index + 1;
    while (closeIndex < lines.length && !isClosingFence(lines[closeIndex] ?? "", marker)) {
      closeIndex += 1;
    }
    if (closeIndex === lines.length) {
      continue;
    }

    if (textStart < index) {
      blocks.push({ kind: "text", content: lines.slice(textStart, index).join("") });
    }
    const rawBody = lines.slice(index + 1, closeIndex).join("");
    const body = rawBody.endsWith("\n") ? rawBody.slice(0, -1) : rawBody;
    blocks.push({
      kind: "fenced",
      opener,
      body,
      closer: `${rawBody.endsWith("\n") ? "\n" : ""}${lines[closeIndex] ?? ""}`,
    });
    index = closeIndex;
    textStart = closeIndex + 1;
  }

  if (textStart < lines.length) {
    blocks.push({ kind: "text", content: lines.slice(textStart).join("") });
  }
  return blocks;
}

export function splitMarkdownByBudget(markdown: string, budget: number): string[] {
  if (!Number.isInteger(budget) || budget <= 0) {
    throw new RangeError("Markdown byte budget must be a positive integer");
  }
  if (!markdown) {
    return [];
  }
  if (bytes(markdown) <= budget) {
    return [markdown];
  }

  const chunks: string[] = [];
  let current = "";
  for (const block of tokenizeMarkdown(markdown)) {
    const pieces = block.kind === "fenced" ? splitFencedBlock(block, budget) : splitTextBlock(block.content, budget);
    for (const piece of pieces) {
      if (bytes(current + piece) <= budget) {
        current += piece;
      } else {
        if (current) {
          chunks.push(current);
        }
        current = piece;
      }
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}
