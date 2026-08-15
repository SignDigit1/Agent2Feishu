import { posix, win32 } from "node:path";

const secretKey = String.raw`\b(?:(?:[A-Za-z][A-Za-z0-9]*[_-])+)?(?:access[_-]?token|api[_-]?key|authorization|password|refresh[_-]?token|secret|token)\b`;
const secretAssignment = new RegExp(
  String.raw`(${secretKey})\s*(=|:)\s*(?:(?:Basic|Bearer)\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,;]+)|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)`,
  "gi",
);

const posixPathAtom = "(?:\\\\.|[^\\s/\\\"'`<>()[\\]{}\\\\])";
const posixPathSegment = String.raw`${posixPathAtom}+(?:\s+${posixPathAtom}+)*`;
const posixPath = String.raw`/(?:${posixPathSegment}/)*${posixPathSegment}`;
const localFileUrl = new RegExp(String.raw`\bfile:\/\/(${posixPath})`, "gi");
const posixAbsolutePath = new RegExp(String.raw`(?<![:/\w])${posixPath}`, "g");

const quotedWindowsAbsolutePath = /"([A-Za-z]:\\(?:[^"\\\r\n]+\\)*[^"\\\r\n]+)"/g;
const windowsPathSegment = "(?:\\\\ |[^\\s\\\"'`<>()[\\]{}\\\\])+";
const windowsAbsolutePath = new RegExp(String.raw`\b[A-Za-z]:\\(?:${windowsPathSegment}\\)*${windowsPathSegment}`, "g");
const codexAnnotation = /:codex-annotation\{index="\d+"\}[ \t]*/g;
const codexCitation = /\uE200(?:cite|filecite)\uE202[^\uE201\r\n]*\uE201/g;

function decodedBasename(path: string): string {
  try {
    return posix.basename(decodeURIComponent(path));
  } catch {
    return posix.basename(path);
  }
}

export function redactForFeishu(value: string): string {
  return value
    .replace(codexAnnotation, "")
    .replace(codexCitation, "")
    .replace(localFileUrl, (_match, path: string) => decodedBasename(path))
    .replace(posixAbsolutePath, (path) => posix.basename(path))
    .replace(quotedWindowsAbsolutePath, (_match, path: string) => `"${win32.basename(path)}"`)
    .replace(windowsAbsolutePath, (path) => win32.basename(path))
    .replace(secretAssignment, (_match, key: string, separator: string) => `${key}${separator === ":" ? ": " : "="}[REDACTED]`);
}
