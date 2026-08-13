import { execFile } from "node:child_process";
import { chmod, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);

it("runs the installed setup-status command without loading TypeScript sources", async () => {
  // Break caught: the deployed control bundle importing bridge `src/*.ts`, which plain Node cannot execute.
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");
  await execFileAsync("pnpm", ["--filter", "@codex-feishu/control-cli", "build"], { cwd: workspaceRoot });
  const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-runtime-"));
  const helper = path.join(root, "keychain-helper");
  const installedEntry = path.join(root, "control.js");
  await writeFile(helper, "#!/bin/sh\nexit 3\n", "utf8");
  await chmod(helper, 0o700);
  await symlink(path.join(workspaceRoot, "apps/control-cli/dist/main.js"), installedEntry);

  const result = await execFileAsync(process.execPath, [installedEntry, "setup", "--status", "--json"], {
    env: { ...process.env, CODEX_FEISHU_KEYCHAIN_HELPER: helper },
  });

  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({ configured: false });
});
