export interface ChatNameInput {
  project: string | null;
  thread: string;
  archived: boolean;
}

export function expectedChatName({ project, thread, archived }: ChatNameInput): string {
  const name = project === null || project.trim().length === 0 ? thread : `${project} | ${thread}`;
  return archived ? `[已归档] ${name}` : name;
}
