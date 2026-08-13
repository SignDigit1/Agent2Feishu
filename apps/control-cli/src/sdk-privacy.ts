import type { Logger } from "@larksuiteoapi/node-sdk";

const ignore = (): void => undefined;

/**
 * The official SDK's default logger writes constructor and request errors to
 * stdout. The control CLI has a one-JSON stdout protocol and handles errors at
 * its own fixed redaction boundary, so SDK logging is intentionally disabled.
 */
export const SILENT_SDK_LOGGER: Logger = Object.freeze({
  error: ignore,
  warn: ignore,
  info: ignore,
  debug: ignore,
  trace: ignore,
});
