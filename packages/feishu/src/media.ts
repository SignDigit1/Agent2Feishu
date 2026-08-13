import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { InboundFeishuAttachment, InboundFeishuMessage } from "@codex-feishu/core/contracts";
import type { Client } from "@larksuiteoapi/node-sdk";

export const MAX_ATTACHMENT_COUNT = 5;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const ABANDONED_ATTACHMENT_AGE_MS = 24 * 60 * 60 * 1_000;

export type AttachmentErrorCode =
  | "too_many_attachments"
  | "attachment_too_large"
  | "unsupported_media"
  | "unsafe_attachment_path"
  | "attachment_download_failed";

export class AttachmentDownloadError extends Error {
  constructor(readonly code: AttachmentErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = "AttachmentDownloadError";
  }
}

export interface LocalAttachment {
  kind: "image" | "file";
  path: string;
  sizeBytes: number;
}

export interface AttachmentResourceInput {
  messageId: string;
  attachment: InboundFeishuAttachment;
  kind: LocalAttachment["kind"];
}

export type AttachmentResourceFetcher = (input: AttachmentResourceInput) => Promise<Readable>;

export interface AttachmentLimits {
  tempRoot: string;
  turnId: string;
  fetchResource: AttachmentResourceFetcher;
  maxAttachments?: number;
  maxBytes?: number;
  randomBasename?: () => string;
}

export interface AttachmentPreflightLimits {
  maxAttachments?: number;
  maxBytes?: number;
}

function kindOf(attachment: InboundFeishuAttachment): LocalAttachment["kind"] {
  const mime = attachment.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("audio/") || mime.startsWith("video/")) {
    throw new AttachmentDownloadError("unsupported_media");
  }
  return mime.startsWith("image/") ? "image" : "file";
}

export function preflightAttachments(
  message: Pick<InboundFeishuMessage, "attachments">,
  limits: AttachmentPreflightLimits = {},
): void {
  const maxAttachments = limits.maxAttachments ?? MAX_ATTACHMENT_COUNT;
  const maxBytes = limits.maxBytes ?? MAX_ATTACHMENT_BYTES;
  if (message.attachments.length > maxAttachments) throw new AttachmentDownloadError("too_many_attachments");
  for (const attachment of message.attachments) {
    kindOf(attachment);
    if (attachment.sizeBytes !== null && (attachment.sizeBytes < 0 || attachment.sizeBytes > maxBytes)) {
      throw new AttachmentDownloadError("attachment_too_large");
    }
  }
}

function turnDirectory(tempRoot: string, turnId: string): string {
  return path.join(tempRoot, createHash("sha256").update(turnId).digest("hex"));
}

function safeExtension(name: string): string {
  const extension = path.extname(path.basename(name)).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/u.test(extension) ? extension : "";
}

async function requirePrivateDirectory(directory: string, create = false): Promise<void> {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const entry = await lstat(directory);
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new AttachmentDownloadError("unsafe_attachment_path");
  await import("node:fs/promises").then(({ chmod }) => chmod(directory, 0o700));
}

function byteLimit(maxBytes: number, size: { value: number }): Transform {
  return new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size.value += buffer.length;
      if (size.value > maxBytes) callback(new AttachmentDownloadError("attachment_too_large"));
      else callback(null, buffer);
    },
  });
}

async function streamOne(
  stream: Readable,
  outputPath: string,
  maxBytes: number,
): Promise<number> {
  const size = { value: 0 };
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(outputPath, flags, 0o600);
  try {
    await pipeline(stream, byteLimit(maxBytes, size), createWriteStream(outputPath, { fd: handle.fd, autoClose: false }));
  } finally {
    await handle.close();
  }
  const written = await lstat(outputPath);
  if (written.isSymbolicLink() || !written.isFile()) throw new AttachmentDownloadError("unsafe_attachment_path");
  return size.value;
}

export async function downloadAttachments(
  message: Pick<InboundFeishuMessage, "messageId" | "attachments">,
  limits: AttachmentLimits,
): Promise<LocalAttachment[]> {
  preflightAttachments(message, limits);
  if (message.attachments.length === 0) return [];
  const maxBytes = limits.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const basename = limits.randomBasename ?? (() => randomUUID().replaceAll("-", ""));
  const directory = turnDirectory(limits.tempRoot, limits.turnId);
  let ownsDirectory = false;
  try {
    await requirePrivateDirectory(limits.tempRoot, true);
    await mkdir(directory, { mode: 0o700 });
    ownsDirectory = true;
    await requirePrivateDirectory(directory);

    const downloaded: LocalAttachment[] = [];
    for (const attachment of message.attachments) {
      const kind = kindOf(attachment);
      const randomName = basename();
      if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(randomName)) throw new AttachmentDownloadError("unsafe_attachment_path");
      const outputPath = path.join(directory, `${randomName}${safeExtension(attachment.name)}`);
      if (path.dirname(outputPath) !== directory) throw new AttachmentDownloadError("unsafe_attachment_path");
      const stream = await limits.fetchResource({ messageId: message.messageId, attachment, kind });
      const sizeBytes = await streamOne(stream, outputPath, maxBytes);
      downloaded.push({ kind, path: outputPath, sizeBytes });
    }
    return downloaded;
  } catch (error) {
    if (ownsDirectory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof AttachmentDownloadError) throw error;
    throw new AttachmentDownloadError("attachment_download_failed", { cause: error });
  }
}

export async function cleanupAttachments(turnId: string, tempRoot: string): Promise<void> {
  await requirePrivateDirectory(tempRoot);
  const directory = turnDirectory(tempRoot, turnId);
  const entry = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (entry === null) return;
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new AttachmentDownloadError("unsafe_attachment_path");
  await rm(directory, { recursive: true });
}

export async function cleanupAbandonedAttachments(
  tempRoot: string,
  options: { now?: () => number; maxAgeMs?: number } = {},
): Promise<void> {
  await requirePrivateDirectory(tempRoot, true);
  const now = (options.now ?? Date.now)();
  const maxAgeMs = options.maxAgeMs ?? ABANDONED_ATTACHMENT_AGE_MS;
  for (const name of await readdir(tempRoot)) {
    const candidate = path.join(tempRoot, name);
    const entry = await lstat(candidate);
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const metadata = await stat(candidate);
    if (now - metadata.mtimeMs > maxAgeMs) await rm(candidate, { recursive: true });
  }
}

type MediaClient = Pick<Client, "im">;

export function createOfficialAttachmentResourceFetcher(client: MediaClient): AttachmentResourceFetcher {
  return async ({ messageId, attachment, kind }) => {
    const resource = await client.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: attachment.fileKey },
      params: { type: kind === "image" ? "image" : "file" },
    });
    return resource.getReadableStream();
  };
}
