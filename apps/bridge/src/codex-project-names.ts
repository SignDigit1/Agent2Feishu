import { readFile } from "node:fs/promises";
import path from "node:path";

interface ProjectState {
  "local-projects"?: Record<string, { id?: unknown; name?: unknown; rootPaths?: unknown }>;
  "project-order"?: unknown;
  "thread-project-assignments"?: Record<string, { projectKind?: unknown; projectId?: unknown }>;
}

export interface CodexLocalProject {
  id: string;
  name: string;
  rootPaths: readonly string[];
}

export interface ProjectNameResolver {
  refresh(): Promise<boolean>;
  nameForThread(threadId: string, cwd?: string | null): string | null;
  listProjects?(): readonly CodexLocalProject[];
}

/** Reads the Codex desktop project's user-edited display name without treating it as project identity. */
export class CodexProjectNameResolver implements ProjectNameResolver {
  readonly #statePath: string;
  #namesByThread = new Map<string, string>();
  #projects: CodexLocalProject[] = [];
  #refreshing: Promise<boolean> | undefined;

  constructor(statePath: string) {
    this.#statePath = statePath;
  }

  refresh(): Promise<boolean> {
    if (this.#refreshing !== undefined) return this.#refreshing;
    this.#refreshing = this.#load().finally(() => { this.#refreshing = undefined; });
    return this.#refreshing;
  }

  nameForThread(threadId: string, cwd?: string | null): string | null {
    const assigned = this.#namesByThread.get(threadId);
    if (assigned !== undefined) return assigned;
    const normalizedCwd = normalizedPath(cwd);
    if (normalizedCwd === null) return null;
    const matches = this.#projects.flatMap((project) => project.rootPaths.flatMap((rootPath) => {
      const normalizedRoot = normalizedPath(rootPath);
      if (normalizedRoot === null || (normalizedCwd !== normalizedRoot && !normalizedCwd.startsWith(`${normalizedRoot}${path.sep}`))) {
        return [];
      }
      return [{ name: project.name, rootLength: normalizedRoot.length }];
    }));
    const longest = Math.max(-1, ...matches.map((match) => match.rootLength));
    const names = [...new Set(matches.filter((match) => match.rootLength === longest).map((match) => match.name))];
    return names.length === 1 ? names[0]! : null;
  }

  listProjects(): readonly CodexLocalProject[] {
    return this.#projects.map((project) => ({ ...project, rootPaths: [...project.rootPaths] }));
  }

  async #load(): Promise<boolean> {
    try {
      const state = JSON.parse(await readFile(this.#statePath, "utf8")) as ProjectState;
      const projects = state["local-projects"] ?? {};
      const assignments = state["thread-project-assignments"] ?? {};
      const names = new Map<string, string>();
      for (const [threadId, assignment] of Object.entries(assignments)) {
        if (assignment.projectKind !== "local" || typeof assignment.projectId !== "string") continue;
        const name = projects[assignment.projectId]?.name;
        if (typeof name !== "string" || name.trim().length === 0) continue;
        names.set(threadId, name.trim());
      }
      const validProjects = new Map<string, CodexLocalProject>();
      for (const [projectId, project] of Object.entries(projects)) {
        if (typeof project.name !== "string" || project.name.trim().length === 0 || !Array.isArray(project.rootPaths)) continue;
        const rootPaths = project.rootPaths
          .filter((rootPath): rootPath is string => typeof rootPath === "string" && rootPath.trim().length > 0)
          .map((rootPath) => rootPath.trim());
        if (rootPaths.length === 0) continue;
        validProjects.set(projectId, { id: projectId, name: project.name.trim(), rootPaths });
      }
      const orderedProjectIds = Array.isArray(state["project-order"])
        ? state["project-order"].filter((projectId): projectId is string => typeof projectId === "string")
        : [];
      const orderedProjects: CodexLocalProject[] = [];
      const appended = new Set<string>();
      for (const projectId of orderedProjectIds) {
        const project = validProjects.get(projectId);
        if (project === undefined || appended.has(projectId)) continue;
        appended.add(projectId);
        orderedProjects.push(project);
      }
      for (const [projectId, project] of validProjects) {
        if (appended.has(projectId)) continue;
        orderedProjects.push(project);
      }
      const changed = !sameNames(this.#namesByThread, names) || !sameProjects(this.#projects, orderedProjects);
      if (changed) {
        this.#namesByThread = names;
        this.#projects = orderedProjects;
      }
      return changed;
    } catch {
      // Codex updates this file atomically. Keep the last valid snapshot if a
      // read races with replacement or an older client does not expose it.
      return false;
    }
  }
}

function normalizedPath(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : path.resolve(trimmed);
}

function sameProjects(left: readonly CodexLocalProject[], right: readonly CodexLocalProject[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((project, index) => {
    const candidate = right[index];
    return candidate !== undefined
      && project.id === candidate.id
      && project.name === candidate.name
      && project.rootPaths.length === candidate.rootPaths.length
      && project.rootPaths.every((rootPath, rootIndex) => candidate.rootPaths[rootIndex] === rootPath);
  });
}

function sameNames(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [threadId, name] of left) {
    if (right.get(threadId) !== name) return false;
  }
  return true;
}
