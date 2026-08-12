export interface ChatNameInput {
  project: string;
  thread: string;
  archived: boolean;
}

export function expectedChatName({ project, thread, archived }: ChatNameInput): string {
  const name = `${project} | ${thread}`;
  return archived ? `[已归档] ${name}` : name;
}
