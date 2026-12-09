import { expect, it } from "vitest";

import {
  ANTIGRAVITY_AVATAR_BADGE,
  CODEX_AVATAR_BADGE,
  projectAvatarIdentity,
  projectAvatarPng,
  projectAvatarSvg,
} from "../src/project-avatar.js";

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

it("preserves per-project background colors while overlaying an Agent corner badge", async () => {
  const plainSvg = projectAvatarSvg("harness");
  const agSvg = projectAvatarSvg("harness", ANTIGRAVITY_AVATAR_BADGE);
  const cxSvg = projectAvatarSvg("harness", CODEX_AVATAR_BADGE);
  const otherProjectAgSvg = projectAvatarSvg("other-repo", ANTIGRAVITY_AVATAR_BADGE);

  const fillOf = (svg: string) => svg.match(/<rect width="256" height="256" rx="48" fill="([^"]+)"/)?.[1];
  expect(fillOf(agSvg)).toBe(fillOf(plainSvg));
  expect(fillOf(cxSvg)).toBe(fillOf(plainSvg));
  expect(fillOf(otherProjectAgSvg)).not.toBe(fillOf(agSvg));

  expect(agSvg).toContain('data-agent-badge="AG"');
  expect(cxSvg).toContain('data-agent-badge="CX"');
  expect(projectAvatarIdentity("harness", ANTIGRAVITY_AVATAR_BADGE)).toBe("project-name-v1:project:harness:badge:AG");

  const agPng = await projectAvatarPng("harness", ANTIGRAVITY_AVATAR_BADGE);
  expect(agPng.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
});
