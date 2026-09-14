export interface ChatNameInput {
  project: string | null;
  thread: string;
  archived: boolean;
}

const FEISHU_CHAT_NAME_LIMIT = 64;
const FEISHU_TRUNCATION_SUFFIX = "...";

export function expectedChatName({ thread, archived }: ChatNameInput): string {
  const decorated = archived ? `[已归档] ${thread}` : thread;
  const characters = Array.from(decorated);
  if (characters.length <= FEISHU_CHAT_NAME_LIMIT) return decorated;

  return `${characters
    .slice(0, FEISHU_CHAT_NAME_LIMIT - FEISHU_TRUNCATION_SUFFIX.length)
    .join("")}${FEISHU_TRUNCATION_SUFFIX}`;
}
