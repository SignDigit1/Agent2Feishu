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
const responseAnnotationsHeader = "# Response annotations:";
const responseAnnotationsTag = "<response-annotations>";
const responseAnnotationsCloseTag = "</response-annotations>";
const myRequestHeader = "## My request:";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compactReference(value: string): string {
  const compact = value.replace(/\s+/gu, " ").trim();
  return compact.length <= 160 ? compact : `${compact.slice(0, 159)}…`;
}

function renderResponseAnnotations(value: string): string {
  value = value.replace(/^\s*<in-app-browser-context\b[^>]*>[\s\S]*?\n<\/?in-app-browser-context>\s*(?:## My request:\s*)?/u, "");
  const questionReply = value.trim().match(/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/u);
  if (questionReply !== null) {
    try {
      const answers: unknown = JSON.parse(questionReply[1]!);
      if (Array.isArray(answers) && answers.every((answer) => isRecord(answer) && typeof answer.question === "string" && typeof answer.answer === "string")) {
        return answers.map((answer) => `↪ 引用\n│ ${compactReference(answer.question)}\n\n💬 输入\n${answer.answer}`).join("\n\n");
      }
    } catch {
      // Preserve unrecognized input; only the known question-reply format is rendered.
    }
  }
  const leadingWhitespace = value.match(/^\s*/u)?.[0] ?? "";
  const input = value.slice(leadingWhitespace.length);
  if (!input.startsWith(responseAnnotationsHeader)) return value;

  const requestIndex = input.indexOf(myRequestHeader);
  const annotationRegion = requestIndex === -1 ? input : input.slice(0, requestIndex);
  const request = requestIndex === -1 ? "" : input.slice(requestIndex + myRequestHeader.length).trim();
  const openIndex = annotationRegion.indexOf(responseAnnotationsTag);
  const closeIndex = annotationRegion.indexOf(responseAnnotationsCloseTag, openIndex + responseAnnotationsTag.length);
  const jsonRegion = openIndex === -1
    ? ""
    : annotationRegion.slice(
      openIndex + responseAnnotationsTag.length,
      closeIndex === -1 ? annotationRegion.length : closeIndex,
    );
  const arrayStart = jsonRegion.indexOf("[");
  const arrayEnd = jsonRegion.lastIndexOf("]");
  const rendered: string[] = [];

  if (arrayStart !== -1 && arrayEnd > arrayStart) {
    try {
      const parsed: unknown = JSON.parse(jsonRegion.slice(arrayStart, arrayEnd + 1));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!isRecord(item)) continue;
          const reference = typeof item.text === "string" ? compactReference(item.text) : "";
          const annotation = typeof item.annotation === "string" ? item.annotation.trim() : "";
          if (reference.length === 0 && annotation.length === 0) continue;
          if (reference.length === 0) rendered.push(`💬 输入\n${annotation}`);
          else if (annotation.length === 0) rendered.push(`↪ 引用\n│ ${reference}`);
          else rendered.push(`↪ 引用\n│ ${reference}\n\n💬 输入\n${annotation}`);
        }
      }
    } catch {
      // Malformed Codex transport metadata is omitted instead of exposed to Feishu.
    }
  }

  if (request.length > 0) rendered.push(rendered.length === 0 ? request : `💬 补充输入\n${request}`);
  return rendered.join("\n\n");
}

function decodedBasename(path: string): string {
  try {
    return posix.basename(decodeURIComponent(path));
  } catch {
    return posix.basename(path);
  }
}

export function redactForFeishu(value: string): string {
  return renderResponseAnnotations(value)
    .replace(codexAnnotation, "")
    .replace(codexCitation, "")
    .replace(localFileUrl, (_match, path: string) => decodedBasename(path))
    .replace(posixAbsolutePath, (path) => posix.basename(path))
    .replace(quotedWindowsAbsolutePath, (_match, path: string) => `"${win32.basename(path)}"`)
    .replace(windowsAbsolutePath, (path) => win32.basename(path))
    .replace(secretAssignment, (_match, key: string, separator: string) => `${key}${separator === ":" ? ": " : "="}[REDACTED]`);
}

export function redactSecretsForFeishu(value: string): string {
  return value.replace(
    secretAssignment,
    (_match, key: string, separator: string) => `${key}${separator === ":" ? ": " : "="}[REDACTED]`,
  );
}
