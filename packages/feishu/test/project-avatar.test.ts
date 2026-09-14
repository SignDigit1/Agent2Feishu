import { expect, it } from "vitest";

import { projectAvatarIdentity, projectAvatarPng, projectAvatarSvg } from "../src/project-avatar.js";

it("keeps the same complete project identity across restarts", () => {
  expect(projectAvatarIdentity("  harness  ")).toBe("project-name-v1:project:harness");
});

it("renders the complete escaped project name across as many lines as needed", () => {
  const svg = projectAvatarSvg("very-long-项目<&name");
  expect(svg).toContain(">very-</text>");
  expect(svg).toContain(">long-</text>");
  expect(svg).toContain("项目&lt;&amp;");
  expect(svg).toContain("name");
});

it("uses one neutral identity and readable label for unassociated projects", () => {
  expect(projectAvatarIdentity(null)).toBe("project-name-v1:unassociated");
  expect(projectAvatarIdentity("   ")).toBe("project-name-v1:unassociated");
  expect(projectAvatarSvg(null)).toContain("未关联");
});

it("produces a valid PNG", async () => {
  const image = await projectAvatarPng("harness");
  expect(image.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
});
