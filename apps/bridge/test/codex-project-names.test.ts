import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CodexProjectNameResolver } from "../src/codex-project-names.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("Codex project names", () => {
  it("refreshes a user-edited project name through the stable project assignment", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-project-name-"));
    directories.push(root);
    const statePath = path.join(root, "state.json");
    const writeState = (name: string) => writeFile(statePath, JSON.stringify({
      "local-projects": { "project-1": { id: "project-1", name, rootPaths: ["/repo"] } },
      "thread-project-assignments": { "thread-1": { projectKind: "local", projectId: "project-1" } },
    }));
    await writeState("旧名称");
    const resolver = new CodexProjectNameResolver(statePath);

    await expect(resolver.refresh()).resolves.toBe(true);
    expect(resolver.nameForThread("thread-1")).toBe("旧名称");
    expect(resolver.listProjects()).toEqual([{ id: "project-1", name: "旧名称", rootPaths: ["/repo"] }]);

    await expect(resolver.refresh()).resolves.toBe(false);

    await writeState("新名称");
    await expect(resolver.refresh()).resolves.toBe(true);
    expect(resolver.nameForThread("thread-1")).toBe("新名称");
    expect(resolver.listProjects()).toEqual([{ id: "project-1", name: "新名称", rootPaths: ["/repo"] }]);
  });

  it("returns valid Codex projects in the user's project order", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-project-name-"));
    directories.push(root);
    const statePath = path.join(root, "state.json");
    await writeFile(statePath, JSON.stringify({
      "local-projects": {
        first: { name: "第一个", rootPaths: ["/first"] },
        second: { name: "第二个", rootPaths: ["/second"] },
        invalid: { name: "无目录", rootPaths: [] },
      },
      "project-order": ["second", "first"],
    }));
    const resolver = new CodexProjectNameResolver(statePath);

    await resolver.refresh();

    expect(resolver.listProjects()).toEqual([
      { id: "second", name: "第二个", rootPaths: ["/second"] },
      { id: "first", name: "第一个", rootPaths: ["/first"] },
    ]);
  });

  it("keeps the last valid snapshot during an incomplete state-file update", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-project-name-"));
    directories.push(root);
    const statePath = path.join(root, "state.json");
    await writeFile(statePath, JSON.stringify({
      "local-projects": { "project-1": { name: "项目", rootPaths: ["/repo"] } },
      "thread-project-assignments": { "thread-1": { projectKind: "local", projectId: "project-1" } },
    }));
    const resolver = new CodexProjectNameResolver(statePath);
    await resolver.refresh();

    await writeFile(statePath, "{");
    await resolver.refresh();

    expect(resolver.nameForThread("thread-1")).toBe("项目");
    expect(resolver.listProjects()).toEqual([{ id: "project-1", name: "项目", rootPaths: ["/repo"] }]);
  });
});
