export interface ChatNameInput {
  project: string | null;
  thread: string;
  archived: boolean;
  prefix?: string | null;
}

const FEISHU_CHAT_NAME_LIMIT = 64;
const FEISHU_TRUNCATION_SUFFIX = "...";

export function expectedChatName({ thread, archived, prefix }: ChatNameInput): string {
  const normalizedPrefix = prefix?.trim() ?? "";
  const withPrefix = normalizedPrefix.length > 0 ? `${normalizedPrefix} ${thread}` : thread;
  const decorated = archived ? `[已归档] ${withPrefix}` : withPrefix;
  const characters = Array.from(decorated);
  if (characters.length <= FEISHU_CHAT_NAME_LIMIT) return decorated;

  return `${characters
    .slice(0, FEISHU_CHAT_NAME_LIMIT - FEISHU_TRUNCATION_SUFFIX.length)
    .join("")}${FEISHU_TRUNCATION_SUFFIX}`;
}
