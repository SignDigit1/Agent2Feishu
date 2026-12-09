import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export interface TranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  content?: string;
  thinking?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
  truncated_fields?: string[];
}

export interface ParsedTranscriptTurn {
  id: string;
  status: "completed" | "inProgress";
  startedAt: number | null;
  completedAt: number | null;
  userText: string | null;
  assistantText: string | null;
}

const USER_REQUEST_PATTERN = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u;

export function stripUserRequestEnvelope(raw: string): string {
  const match = raw.match(USER_REQUEST_PATTERN);
  if (match && typeof match[1] === "string") {
    return match[1].trim();
  }
  return raw.trim();
}

export function defaultAntigravityTranscriptPath(conversationId: string, home = homedir()): string {
  return path.join(
    home,
    ".gemini",
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

export function siblingFullTranscriptPath(transcriptPath: string): string | null {
  const base = path.basename(transcriptPath);
  if (base !== "transcript.jsonl") return null;
  return path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
}

function parseJsonLines(raw: string): TranscriptStep[] {
  const steps: TranscriptStep[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        steps.push(parsed as TranscriptStep);
      }
    } catch {
      // Skip partial trailing line while the transcript is still being written.
    }
  }
  return steps;
}

async function readFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function resolveFullContentForStep(
  transcriptPath: string,
  stepIndex: number | undefined,
): Promise<string | null> {
  if (stepIndex === undefined) return null;
  const fullPath = siblingFullTranscriptPath(transcriptPath);
  if (fullPath === null) return null;
  const raw = await readFileIfExists(fullPath);
  if (raw === null) return null;
  for (const step of parseJsonLines(raw)) {
    if (step.step_index === stepIndex && typeof step.content === "string" && step.content.trim().length > 0) {
      return step.content;
    }
  }
  return null;
}

function isFinalAssistantStep(step: TranscriptStep): boolean {
  if (step.type !== "PLANNER_RESPONSE") return false;
  if (typeof step.content !== "string" || step.content.trim().length === 0) return false;
  // Steps with tool_calls are intermediate commentary; final responses omit tool_calls or have empty tool_calls.
  if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) return false;
  return true;
}

function isUserInputStep(step: TranscriptStep): boolean {
  return step.type === "USER_INPUT" && typeof step.content === "string" && step.content.trim().length > 0;
}

function toEpochSeconds(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export interface ExtractedAssistantMessage {
  text: string;
  stepIndex: number | null;
}

/**
 * Reads the last visible assistant message and its monotonic `step_index` from
 * an Antigravity `transcript.jsonl`, automatically falling back to sibling
 * `transcript_full.jsonl` if the compact transcript truncated `content`.
 */
export async function extractLastAssistantMessageWithStep(
  transcriptPath: string,
): Promise<ExtractedAssistantMessage | null> {
  const raw = await readFileIfExists(transcriptPath);
  if (raw === null) return null;
  const steps = parseJsonLines(raw);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (!isFinalAssistantStep(step)) continue;
    const stepIndex = typeof step.step_index === "number" ? step.step_index : null;
    if (Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content")) {
      const full = await resolveFullContentForStep(transcriptPath, step.step_index);
      if (full !== null) return { text: full.trim(), stepIndex };
    }
    return { text: step.content!.trim(), stepIndex };
  }
  return null;
}

export async function extractLastAssistantMessage(transcriptPath: string): Promise<string | null> {
  const extracted = await extractLastAssistantMessageWithStep(transcriptPath);
  return extracted?.text ?? null;
}

/**
 * Extracts turn-grouped user/assistant exchanges from `transcript.jsonl`
 * (resolving truncated assistant responses via `transcript_full.jsonl`).
 */
export async function extractTurnsFromTranscript(transcriptPath: string): Promise<ParsedTranscriptTurn[]> {
  const raw = await readFileIfExists(transcriptPath);
  if (raw === null) return [];
  const steps = parseJsonLines(raw);
  const fullStepsRaw = siblingFullTranscriptPath(transcriptPath)
    ? await readFileIfExists(siblingFullTranscriptPath(transcriptPath)!)
    : null;
  const fullContentByIndex = new Map<number, string>();
  if (fullStepsRaw !== null) {
    for (const step of parseJsonLines(fullStepsRaw)) {
      if (typeof step.step_index === "number" && typeof step.content === "string") {
        fullContentByIndex.set(step.step_index, step.content);
      }
    }
  }

  const turns: ParsedTranscriptTurn[] = [];
  let current: ParsedTranscriptTurn | null = null;

  for (const step of steps) {
    if (isUserInputStep(step)) {
      const rawContent =
        Array.isArray(step.truncated_fields) &&
        step.truncated_fields.includes("content") &&
        typeof step.step_index === "number" &&
        fullContentByIndex.has(step.step_index)
          ? fullContentByIndex.get(step.step_index)!
          : step.content!;
      const cleaned = stripUserRequestEnvelope(rawContent);
      if (!cleaned) continue;
      current = {
        id: `step-${step.step_index ?? turns.length}`,
        status: "inProgress",
        startedAt: toEpochSeconds(step.created_at),
        completedAt: null,
        userText: cleaned,
        assistantText: null,
      };
      turns.push(current);
      continue;
    }

    if (isFinalAssistantStep(step)) {
      const text =
        Array.isArray(step.truncated_fields) &&
        step.truncated_fields.includes("content") &&
        typeof step.step_index === "number" &&
        fullContentByIndex.has(step.step_index)
          ? fullContentByIndex.get(step.step_index)!.trim()
          : step.content!.trim();
      if (current === null) {
        current = {
          id: `step-${step.step_index ?? turns.length}`,
          status: "completed",
          startedAt: toEpochSeconds(step.created_at),
          completedAt: toEpochSeconds(step.created_at),
          userText: null,
          assistantText: text,
        };
        turns.push(current);
      } else {
        current.assistantText = text;
        current.status = "completed";
        current.completedAt = toEpochSeconds(step.created_at);
      }
    }
  }

  return turns;
}

/**
 * Builds a compact context summary of recent turns from an idle Antigravity
 * conversation so a chained follow-up `CreateConversation` retains continuity.
 */
export async function buildContinuationSummary(
  transcriptPath: string,
  options: { maxTurns?: number; maxChars?: number } = {},
): Promise<string | null> {
  const maxTurns = options.maxTurns ?? 4;
  const maxChars = options.maxChars ?? 3_000;
  const turns = await extractTurnsFromTranscript(transcriptPath);
  if (turns.length === 0) return null;

  const recent = turns.slice(-maxTurns);
  const parts: string[] = [];
  for (const turn of recent) {
    if (turn.userText) parts.push(`User: ${turn.userText}`);
    if (turn.assistantText) parts.push(`Assistant: ${turn.assistantText}`);
  }
  if (parts.length === 0) return null;

  const joined = parts.join("\n\n");
  if (joined.length <= maxChars) return joined;
  return `...(earlier context truncated)\n\n${joined.slice(joined.length - maxChars)}`;
}
