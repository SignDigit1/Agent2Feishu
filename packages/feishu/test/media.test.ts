import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import type { InboundFeishuMessage } from "@codex-feishu/core/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AttachmentDownloadError,
  cleanupAbandonedAttachments,
  cleanupAttachments,
  downloadAttachments,
  preflightAttachments,
} from "../src/media.js";

const roots: string[] = [];
const MiB = 1024 * 1024;

function message(attachments: InboundFeishuMessage["attachments"]): InboundFeishuMessage {
  return {
    eventId: "evt-media",
    messageId: "om-media",
    chatId: "oc-media",
    senderOpenId: "ou-owner",
    text: "inspect",
    mentionedBot: true,
    createdAt: 1,
    attachments,
  };
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-media-test-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("bounded Feishu media", () => {
  it("rejects attachment count and declared size before fetching a resource", async () => {
    // Break caught: an oversized Feishu request performing network or disk I/O before admission.
    const root = await tempRoot();
    const fetchResource = vi.fn(async () => Readable.from([Buffer.from("x")]));
    const six = message(Array.from({ length: 6 }, (_, index) => ({
      fileKey: `file-${index}`, name: `${index}.txt`, mimeType: "text/plain", sizeBytes: 1,
    })));
    const huge = message([{ fileKey: "huge", name: "huge.bin", mimeType: "application/octet-stream", sizeBytes: 20 * MiB + 1 }]);

    expect(() => preflightAttachments(six)).toThrowError(expect.objectContaining({ code: "too_many_attachments" }));
    await expect(downloadAttachments(huge, { tempRoot: root, turnId: "turn-huge", fetchResource })).rejects.toMatchObject({ code: "attachment_too_large" });
    expect(fetchResource).not.toHaveBeenCalled();
  });

  it("streams an image and file into a private per-turn directory with random sanitized names", async () => {
    // Break caught: preserving attacker-controlled paths or exposing downloaded files outside the private root.
    const root = await tempRoot();
    const source = new Map([
      ["img", Buffer.from("image")],
      ["code", Buffer.from("const ok = true")],
    ]);
    const files = await downloadAttachments(message([
      { fileKey: "img", name: "../../photo.PNG", mimeType: "image/png", sizeBytes: 5 },
      { fileKey: "code", name: "../../run.TS", mimeType: "text/plain", sizeBytes: 15 },
    ]), {
      tempRoot: root,
      turnId: "turn-media",
      randomBasename: (() => { const values = ["image-random", "file-random"]; return () => values.shift()!; })(),
      fetchResource: async ({ attachment }) => Readable.from([source.get(attachment.fileKey)!]),
    });

    expect(files).toHaveLength(2);
    expect(files.map((file) => file.kind)).toEqual(["image", "file"]);
    expect(files.map((file) => path.basename(file.path))).toEqual(["image-random.png", "file-random.ts"]);
    expect(files.every((file) => file.path.startsWith(`${root}${path.sep}`))).toBe(true);
    expect(await readFile(files[0]!.path, "utf8")).toBe("image");
    expect((await stat(path.dirname(files[0]!.path))).mode & 0o777).toBe(0o700);
    expect((await stat(files[0]!.path)).mode & 0o777).toBe(0o600);
  });

  it("enforces the byte limit while streaming when size is missing and removes partial data", async () => {
    // Break caught: a missing or false Content-Length bypassing the 20 MiB disk limit.
    const root = await tempRoot();
    const payload = message([{ fileKey: "unknown", name: "data.bin", mimeType: null, sizeBytes: null }]);

    await expect(downloadAttachments(payload, {
      tempRoot: root,
      turnId: "turn-stream-limit",
      maxBytes: 4,
      fetchResource: async () => Readable.from([Buffer.from("123"), Buffer.from("45")]),
    })).rejects.toMatchObject({ code: "attachment_too_large" });

    const directory = path.join(root, createHash("sha256").update("turn-stream-limit").digest("hex"));
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a symlink root and cleans partial downloads after a stream error", async () => {
    // Break caught: following a symlink outside the private root or retaining a corrupt partial file.
    const parent = await tempRoot();
    const outside = path.join(parent, "outside");
    const linkedRoot = path.join(parent, "linked");
    await mkdir(outside);
    const outsideTurn = path.join(outside, createHash("sha256").update("turn-link").digest("hex"));
    await mkdir(outsideTurn);
    await writeFile(path.join(outsideTurn, "sentinel"), "keep");
    await symlink(outside, linkedRoot);
    const payload = message([{ fileKey: "file", name: "file.txt", mimeType: "text/plain", sizeBytes: null }]);

    await expect(downloadAttachments(payload, {
      tempRoot: linkedRoot,
      turnId: "turn-link",
      fetchResource: async () => Readable.from([Buffer.from("x")]),
    })).rejects.toMatchObject({ code: "unsafe_attachment_path" });
    await expect(readFile(path.join(outsideTurn, "sentinel"), "utf8")).resolves.toBe("keep");

    const realRoot = path.join(parent, "real");
    const broken = new Readable({ read() { this.push(Buffer.from("partial")); this.destroy(new Error("download broke")); } });
    await expect(downloadAttachments(payload, {
      tempRoot: realRoot,
      turnId: "turn-partial",
      fetchResource: async () => broken,
    })).rejects.toBeInstanceOf(AttachmentDownloadError);
    const directory = path.join(realRoot, createHash("sha256").update("turn-partial").digest("hex"));
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes one terminal turn and only abandoned startup directories older than 24 hours", async () => {
    // Break caught: terminal files surviving indefinitely or the janitor deleting a live download.
    const root = await tempRoot();
    const oldDirectory = path.join(root, "old");
    const freshDirectory = path.join(root, "fresh");
    await mkdir(oldDirectory, { mode: 0o700 });
    await mkdir(freshDirectory, { mode: 0o700 });
    await writeFile(path.join(oldDirectory, "x"), "x");
    const { utimes } = await import("node:fs/promises");
    await utimes(oldDirectory, new Date(0), new Date(0));

    await cleanupAbandonedAttachments(root, { now: () => 24 * 60 * 60 * 1_000 + 1 });
    await expect(lstat(oldDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(freshDirectory)).resolves.toBeDefined();

    await downloadAttachments(message([{ fileKey: "x", name: "x.txt", mimeType: "text/plain", sizeBytes: 1 }]), {
      tempRoot: root,
      turnId: "turn-clean",
      fetchResource: async () => Readable.from([Buffer.from("x")]),
    });
    await cleanupAttachments("turn-clean", root);
    const turnDirectory = path.join(root, createHash("sha256").update("turn-clean").digest("hex"));
    await expect(lstat(turnDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
