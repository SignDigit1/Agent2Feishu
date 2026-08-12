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

type MarkdownBlock = FencedBlock | TextBlock;

const listItem = /^\s*(?:[-+*]\s+|\d+[.)]\s+)/;
const openingFence = /^\s*(`{3,}|~{3,})[^`~]*$/;

function bytes(value: string): number {
  return Buffer.byteLength(value);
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

function splitTextBlock(content: string, budget: number): string[] {
  if (bytes(content) <= budget) {
    return [content];
  }

  const lines = content.split("\n");
  const pieces: string[] = [];
  let current = "";
  for (const line of lines) {
    if (bytes(line) > budget) {
      if (current) {
        pieces.push(current);
        current = "";
      }
      pieces.push(...splitByBytes(line, budget));
      continue;
    }

    const candidate = current ? `${current}\n${line}` : line;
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
  return pieces;
}

function splitFencedBlock(block: FencedBlock, budget: number): string[] {
  const prefix = `${block.opener}\n`;
  const suffix = `\n${block.closer}`;
  const contentBudget = budget - bytes(prefix) - bytes(suffix);
  if (contentBudget < 0) {
    throw new RangeError("Markdown byte budget is smaller than a fenced code wrapper");
  }

  const bodyPieces = block.body ? splitByBytes(block.body, contentBudget) : [""];
  return bodyPieces.map((body) => `${prefix}${body}${suffix}`);
}

function tokenizeMarkdown(markdown: string): MarkdownBlock[] {
  const lines = markdown.split("\n");
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: "text", content: paragraph.join("\n") });
      paragraph = [];
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const opening = line.match(openingFence);
    if (opening) {
      const marker = opening[1] ?? "```";
      const markerCharacter = marker[0] ?? "`";
      const closingFence = new RegExp(`^\\s*${markerCharacter}{${marker.length},}\\s*$`);
      let closeIndex = index + 1;
      while (closeIndex < lines.length && !closingFence.test(lines[closeIndex] ?? "")) {
        closeIndex += 1;
      }
      if (closeIndex < lines.length) {
        flushParagraph();
        blocks.push({
          kind: "fenced",
          opener: line,
          body: lines.slice(index + 1, closeIndex).join("\n"),
          closer: lines[closeIndex] ?? marker,
        });
        index = closeIndex;
        continue;
      }
    }

    if (!line.trim()) {
      flushParagraph();
    } else if (listItem.test(line)) {
      flushParagraph();
      blocks.push({ kind: "text", content: line });
    } else {
      paragraph.push(line);
    }
  }
  flushParagraph();
  return blocks;
}

export function splitMarkdownByBudget(markdown: string, budget: number): string[] {
  if (!Number.isInteger(budget) || budget <= 0) {
    throw new RangeError("Markdown byte budget must be a positive integer");
  }
  if (!markdown) {
    return [];
  }

  const chunks: string[] = [];
  let current = "";
  for (const block of tokenizeMarkdown(markdown)) {
    const pieces = block.kind === "fenced" ? splitFencedBlock(block, budget) : splitTextBlock(block.content, budget);
    for (const piece of pieces) {
      const candidate = current ? `${current}\n\n${piece}` : piece;
      if (bytes(candidate) <= budget) {
        current = candidate;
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
