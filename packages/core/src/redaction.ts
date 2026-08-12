import { posix, win32 } from "node:path";

const secretAssignment = /\b(?:access[_-]?token|api[_-]?key|authorization|password|refresh[_-]?token|secret|token)\b\s*(?:=|:)\s*(?:Bearer\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;\])}]+)/gi;
const posixAbsolutePath = /(?<![:/\w])\/(?:[^\s"'`<>()[\]{}\\])+/g;
const windowsAbsolutePath = /\b[A-Za-z]:\\(?:[^\s"'`<>()[\]{}\\]+\\)*[^\s"'`<>()[\]{}\\]+/g;

export function redactForFeishu(value: string): string {
  return value
    .replace(posixAbsolutePath, (path) => posix.basename(path))
    .replace(windowsAbsolutePath, (path) => win32.basename(path))
    .replace(secretAssignment, (assignment) => {
      const separator = assignment.includes(":") && !assignment.includes("=") ? ": " : "=";
      const key = assignment.split(/\s*(?:=|:)/, 1)[0] ?? "";
      return `${key}${separator}[REDACTED]`;
    });
}
