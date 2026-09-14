import { describe, expect, it, vi } from "vitest";

import {
  DesktopIpcFrameDecodeError,
  DesktopIpcFrameDecoder,
} from "../src/codex-desktop-ipc-framing.js";

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const result = Buffer.allocUnsafe(body.length + 4);
  result.writeUInt32LE(body.length, 0);
  body.copy(result, 4);
  return result;
}

describe("desktop IPC frame decoder", () => {
  it("decodes split and adjacent frames without concatenating accumulated input", () => {
    const messages: unknown[] = [];
    const concat = vi.spyOn(Buffer, "concat");
    try {
      const decoder = new DesktopIpcFrameDecoder(1_048_576, (message) => messages.push(message));
      const input = Buffer.concat([frame({ id: 1 }), frame({ id: 2, text: "x".repeat(8_192) })]);
      concat.mockClear();
      for (let offset = 0; offset < input.length; offset += 37) decoder.push(input.subarray(offset, offset + 37));

      expect(messages).toEqual([{ id: 1 }, { id: 2, text: "x".repeat(8_192) }]);
      expect(concat).not.toHaveBeenCalled();
    } finally {
      concat.mockRestore();
    }
  });

  it("rejects empty, oversized, and malformed frames", () => {
    const empty = Buffer.alloc(4);
    expect(() => new DesktopIpcFrameDecoder(10, () => undefined).push(empty))
      .toThrow(new DesktopIpcFrameDecodeError("invalid desktop IPC frame (0 bytes)"));

    const oversized = Buffer.alloc(4);
    oversized.writeUInt32LE(11, 0);
    expect(() => new DesktopIpcFrameDecoder(10, () => undefined).push(oversized))
      .toThrow(new DesktopIpcFrameDecodeError("invalid desktop IPC frame (11 bytes)"));

    expect(() => new DesktopIpcFrameDecoder(10, () => undefined).push(frame("{")))
      .not.toThrow();
    const malformed = Buffer.allocUnsafe(5);
    malformed.writeUInt32LE(1, 0);
    malformed.write("{", 4);
    expect(() => new DesktopIpcFrameDecoder(10, () => undefined).push(malformed))
      .toThrow(new DesktopIpcFrameDecodeError("invalid desktop IPC JSON"));
  });
});
