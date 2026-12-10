import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";

const SIZE = 256;
const AVATAR_STYLE_VERSION = "project-name-v1";
// Keep project identities stable while forcing one refresh of the old
// "未关联" image. Codex presents projectless tasks under the visible "最近"
// section, so the matching Feishu avatar should use that same label.
const UNASSOCIATED_PROJECT = "project-name-v2:recent";
const execFileAsync = promisify(execFile);

export interface AgentAvatarBadge {
  /** Short 1-3 character label shown in the bottom-right corner badge (e.g. "AG", "CX"). */
  label: string;
  /** CSS fill color for the badge pill (e.g. "#4F46E5"). */
  color?: string;
}

export const ANTIGRAVITY_AVATAR_BADGE: AgentAvatarBadge = Object.freeze({
  label: "AG",
  color: "#4F46E5",
});

export const CODEX_AVATAR_BADGE: AgentAvatarBadge = Object.freeze({
  label: "CX",
  color: "#111827",
});

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.allocUnsafe(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, checksum]);
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const section = hue / 60;
  const intermediate = chroma * (1 - Math.abs((section % 2) - 1));
  const [red, green, blue] =
    section < 1 ? [chroma, intermediate, 0]
      : section < 2 ? [intermediate, chroma, 0]
        : section < 3 ? [0, chroma, intermediate]
          : section < 4 ? [0, intermediate, chroma]
            : section < 5 ? [intermediate, 0, chroma]
              : [chroma, 0, intermediate];
  const match = lightness - chroma / 2;
  return [red, green, blue].map((value) => Math.round((value + match) * 255)) as [number, number, number];
}

function distanceToSegment(
  x: number,
  y: number,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): number {
  const dx = endX - startX;
  const dy = endY - startY;
  const denominator = dx * dx + dy * dy;
  const ratio = denominator === 0 ? 0 : Math.max(0, Math.min(1, ((x - startX) * dx + (y - startY) * dy) / denominator));
  return Math.hypot(x - (startX + ratio * dx), y - (startY + ratio * dy));
}

function iconOpacity(x: number, y: number): number {
  const distances = [
    distanceToSegment(x, y, 95, 68, 54, 128),
    distanceToSegment(x, y, 54, 128, 95, 188),
    distanceToSegment(x, y, 161, 68, 202, 128),
    distanceToSegment(x, y, 202, 128, 161, 188),
    distanceToSegment(x, y, 145, 58, 111, 198),
  ];
  const distance = Math.min(...distances);
  return Math.max(0, Math.min(1, 9.5 - distance));
}

function baseProjectAvatarIdentity(project: string | null): string {
  const normalized = project?.trim() || null;
  return normalized === null ? UNASSOCIATED_PROJECT : `${AVATAR_STYLE_VERSION}:project:${normalized}`;
}

export function projectAvatarIdentity(project: string | null, agentBadge?: AgentAvatarBadge | null): string {
  const base = baseProjectAvatarIdentity(project);
  const label = agentBadge?.label.trim();
  if (!label) return base;
  return `${base}:badge:${label}`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function characterWidth(character: string): number {
  if (/\s/u.test(character)) return 0.35;
  return /^[\x20-\x7e]$/u.test(character) ? 0.58 : 1;
}

function naturalProjectNameSegments(name: string): string[] {
  const characters = Array.from(name);
  const segments: string[] = [];
  let segment = "";
  for (const [index, character] of characters.entries()) {
    const previous = characters[index - 1];
    if (
      segment !== "" &&
      previous !== undefined &&
      /[a-z0-9]/u.test(previous) &&
      /[A-Z]/u.test(character)
    ) {
      segments.push(segment);
      segment = "";
    }
    segment += character;
    if (/[_\-/.\s]/u.test(character)) {
      segments.push(segment);
      segment = "";
    }
  }
  if (segment !== "") segments.push(segment);
  return segments.filter((value) => value !== "");
}

function balancedProjectNameLines(name: string): string[] {
  const characters = Array.from(name);
  const totalWidth = characters.reduce((sum, character) => sum + characterWidth(character), 0);
  if (totalWidth <= 5.5) return [name];
  const naturalSegments = naturalProjectNameSegments(name);
  if (naturalSegments.length >= 2 && naturalSegments.length <= 4) return naturalSegments;
  const lineCount = Math.max(1, Math.min(4, Math.ceil(totalWidth / 5.5)));
  const lines: string[] = [];
  let line = "";
  let width = 0;
  let remainingWidth = totalWidth;
  for (const [index, character] of characters.entries()) {
    const nextWidth = characterWidth(character);
    const remainingLines = lineCount - lines.length;
    const remainingCharacters = characters.length - index;
    const targetWidth = remainingWidth / remainingLines;
    if (line !== "" && width >= targetWidth && remainingCharacters >= remainingLines) {
      lines.push(line);
      line = character;
      width = nextWidth;
      remainingWidth -= targetWidth;
    } else {
      line += character;
      width += nextWidth;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

function projectNameLayout(name: string): { fontSize: number; lines: string[] } {
  const lines = balancedProjectNameLines(name);
  const maximumLineWidth = Math.max(...lines.map((line) =>
    Array.from(line).reduce((sum, character) => sum + characterWidth(character), 0),
  ));
  const horizontalSize = Math.floor(216 / maximumLineWidth);
  const verticalSize = Math.floor(190 / (lines.length * 1.12));
  return { fontSize: Math.max(10, Math.min(62, horizontalSize, verticalSize)), lines };
}

function backgroundColor(project: string | null): [number, number, number] {
  // Hash only the project identity so each project keeps its own distinct color
  // regardless of which Agent badge is overlaid in the corner.
  const identity = baseProjectAvatarIdentity(project);
  const digest = createHash("sha256").update(identity).digest();
  return (
    identity === UNASSOCIATED_PROJECT
      ? ([112, 119, 129] as const)
      : hslToRgb(digest.readUInt16BE(0) % 360, 0.58 + (digest[2]! / 255) * 0.16, 0.43 + (digest[3]! / 255) * 0.08)
  ) as [number, number, number];
}

function renderAgentBadgeSvg(agentBadge?: AgentAvatarBadge | null): string {
  const label = agentBadge?.label.trim();
  if (!label) return "";
  const fill = agentBadge?.color?.trim() || "#1F2937";
  const badgeWidth = label.length <= 2 ? 78 : 94;
  const badgeHeight = 46;
  const x = SIZE - badgeWidth - 14;
  const y = SIZE - badgeHeight - 14;
  const textX = x + badgeWidth / 2;
  const textY = y + 31;
  return `<g data-agent-badge="${escapeXml(label)}"><rect x="${x}" y="${y}" width="${badgeWidth}" height="${badgeHeight}" rx="23" fill="${escapeXml(fill)}" stroke="white" stroke-width="5"/><text x="${textX.toFixed(1)}" y="${textY.toFixed(1)}" text-anchor="middle" font-family="SF Pro Rounded, PingFang SC, Helvetica Neue, sans-serif" font-size="24" font-weight="800" fill="white">${escapeXml(label)}</text></g>`;
}

export function projectAvatarSvg(project: string | null, agentBadge?: AgentAvatarBadge | null): string {
  const name = project?.trim() || "最近";
  const background = backgroundColor(project);
  const fill = `rgb(${background[0]},${background[1]},${background[2]})`;
  const { fontSize, lines } = projectNameLayout(name);
  const lineHeight = fontSize * 1.12;
  const centerY = agentBadge?.label.trim() ? 114 : 128;
  const firstBaseline = centerY - ((lines.length - 1) * lineHeight) / 2 + fontSize * 0.34;
  const text = lines.map((line, index) =>
    `<text x="128" y="${(firstBaseline + index * lineHeight).toFixed(1)}" text-anchor="middle" font-family="SF Pro Rounded, PingFang SC, Helvetica Neue, sans-serif" font-size="${fontSize}" font-weight="700" fill="white">${escapeXml(line)}</text>`,
  ).join("");
  const badge = renderAgentBadgeSvg(agentBadge);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" rx="48" fill="${fill}"/>${text}${badge}</svg>`;
}

function fallbackProjectAvatarPng(project: string | null): Buffer {
  const background = backgroundColor(project);
  const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    const row = y * (SIZE * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < SIZE; x += 1) {
      const offset = row + 1 + x * 4;
      const opacity = iconOpacity(x + 0.5, y + 0.5);
      raw[offset] = Math.round(background[0] + (255 - background[0]) * opacity);
      raw[offset + 1] = Math.round(background[1] + (255 - background[1]) * opacity);
      raw[offset + 2] = Math.round(background[2] + (255 - background[2]) * opacity);
      raw[offset + 3] = 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Generates a project-name PNG using macOS system fonts, with a deterministic colour fallback. */
export async function projectAvatarPng(project: string | null, agentBadge?: AgentAvatarBadge | null): Promise<Buffer> {
  if (process.platform !== "darwin") return fallbackProjectAvatarPng(project);
  const directory = await mkdtemp(join(tmpdir(), "agent2feishu-avatar-"));
  const source = join(directory, "avatar.svg");
  const output = join(directory, "avatar.png");
  try {
    await writeFile(source, projectAvatarSvg(project, agentBadge), "utf8");
    await execFileAsync("/usr/bin/sips", ["-s", "format", "png", source, "--out", output]);
    return await readFile(output);
  } catch {
    return fallbackProjectAvatarPng(project);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
