export class DesktopIpcFrameDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopIpcFrameDecodeError";
  }
}

/**
 * Incrementally decodes the desktop router's uint32-le JSON frames.
 *
 * The previous implementation concatenated the entire accumulated frame for
 * every socket chunk. Large task snapshots therefore copied gigabytes of
 * transient data. This decoder allocates each body once and copies every byte
 * exactly once before parsing it.
 */
export class DesktopIpcFrameDecoder {
  readonly #maximumFrameBytes: number;
  readonly #onMessage: (message: unknown) => void;
  readonly #header = Buffer.allocUnsafe(4);
  #headerOffset = 0;
  #body: Buffer | null = null;
  #bodyOffset = 0;

  constructor(maximumFrameBytes: number, onMessage: (message: unknown) => void) {
    if (!Number.isSafeInteger(maximumFrameBytes) || maximumFrameBytes <= 0) {
      throw new TypeError("maximumFrameBytes must be a positive safe integer");
    }
    this.#maximumFrameBytes = maximumFrameBytes;
    this.#onMessage = onMessage;
  }

  push(input: Buffer): void {
    let offset = 0;
    while (offset < input.length) {
      if (this.#body === null) {
        const headerBytes = Math.min(4 - this.#headerOffset, input.length - offset);
        input.copy(this.#header, this.#headerOffset, offset, offset + headerBytes);
        this.#headerOffset += headerBytes;
        offset += headerBytes;
        if (this.#headerOffset < 4) continue;

        const frameLength = this.#header.readUInt32LE(0);
        this.#headerOffset = 0;
        if (frameLength === 0 || frameLength > this.#maximumFrameBytes) {
          throw new DesktopIpcFrameDecodeError(`invalid desktop IPC frame (${frameLength} bytes)`);
        }
        this.#body = Buffer.allocUnsafe(frameLength);
        this.#bodyOffset = 0;
      }

      const bodyBytes = Math.min(this.#body.length - this.#bodyOffset, input.length - offset);
      input.copy(this.#body, this.#bodyOffset, offset, offset + bodyBytes);
      this.#bodyOffset += bodyBytes;
      offset += bodyBytes;
      if (this.#bodyOffset < this.#body.length) continue;

      const body = this.#body;
      this.#body = null;
      this.#bodyOffset = 0;
      let message: unknown;
      try {
        message = JSON.parse(body.toString("utf8"));
      } catch {
        throw new DesktopIpcFrameDecodeError("invalid desktop IPC JSON");
      }
      this.#onMessage(message);
    }
  }
}
