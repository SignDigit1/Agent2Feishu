export interface ChatNameInput {
  project: string | null;
  thread: string;
  archived: boolean;
}

const FEISHU_CHAT_NAME_LIMIT = 64;
const FEISHU_TRUNCATION_SUFFIX = "...";

export function expectedChatName({ project, thread, archived }: ChatNameInput): string {
  const name = project === null || project.trim().length === 0 ? thread : `${project} | ${thread}`;
  const decorated = archived ? `[已归档] ${name}` : name;
  const characters = Array.from(decorated);
  if (characters.length <= FEISHU_CHAT_NAME_LIMIT) return decorated;

  return `${characters
    .slice(0, FEISHU_CHAT_NAME_LIMIT - FEISHU_TRUNCATION_SUFFIX.length)
    .join("")}${FEISHU_TRUNCATION_SUFFIX}`;
}
