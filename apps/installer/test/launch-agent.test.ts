import { mkdtemp, mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  createInstallPlan,
  main,
  publishStagedRuntime,
  renderLaunchAgent,
  renderNodeWrapper,
  validateUninstallPaths,
} from "../src/main.js";

describe("macOS installer", () => {
  it("renders a secret-free bridge LaunchAgent with absolute executables", () => {
    // Break caught: embedding credentials or relying on launchd's PATH lookup.
    const plist = renderLaunchAgent({
      label: "com.codex-feishu-sync.bridge",
      programArguments: ["/absolute/node", "/app/bridge.js"],
      stdoutPath: "/support/logs/bridge.log",
      stderrPath: "/support/logs/bridge.error.log",
      keepAlive: true,
    });

    expect(plist).toContain("<string>/absolute/node</string>");
    expect(plist).toContain("<string>/app/bridge.js</string>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).not.toMatch(/App Secret|appSecret|secret-value/);
  });

  it("writes a dry-run plan containing only paths and launch actions", async () => {
    // Break caught: dry-run persisting credentials or scheduling deletion of the source repository.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-installer-"));
    const output = path.join(root, "plan.json");
    const workspaceRoot = path.join(root, "source-repository");

    await main(["--dry-run", "--output", output], {
      homeDirectory: path.join(root, "home"),
      workspaceRoot,
      nodePath: "/absolute/node",
      uid: 501,
      version: "2026.08.13-test",
    });

    const text = await readFile(output, "utf8");
    const plan = JSON.parse(text) as { actions: Array<{ type: string; path?: string }> };
    expect(plan.actions.map((action) => action.type)).toEqual([
      "build-typescript",
      "build-swift",
      "validate-plugin",
      "publish-runtime",
      "write-wrapper",
      "write-wrapper",
      "write-wrapper",
      "write-launch-agent",
      "write-launch-agent",
      "launchctl-bootstrap",
      "launchctl-kickstart",
      "launchctl-bootstrap",
      "launchctl-kickstart",
      "write-uninstall-manifest",
    ]);
    expect(text).not.toMatch(/appSecret|App Secret|secret-value/);
    expect(plan.actions.some((action) => action.type === "remove" && action.path === workspaceRoot)).toBe(false);
  });

  it("publishes a staged runtime through an atomically replaced current symlink", async () => {
    // Break caught: exposing a half-copied runtime as current during upgrades.
    const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-publish-"));
    const staging = path.join(root, ".staging-version");
    const version = path.join(root, "versions", "version-2");
    const current = path.join(root, "current");
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, "ready"), "yes", "utf8");

    await publishStagedRuntime({ stagingDirectory: staging, versionDirectory: version, currentLink: current });

    expect(await readlink(current)).toBe(version);
    expect(await readFile(path.join(current, "ready"), "utf8")).toBe("yes");
  });

  it("quotes absolute Node and entry paths in generated wrappers", () => {
    // Break caught: whitespace or shell metacharacters changing the executable launch target.
    expect(renderNodeWrapper("/Applications/Node Runtime/bin/node", "/Support/current/control cli.js")).toBe(
      "#!/bin/sh\nexec '/Applications/Node Runtime/bin/node' '/Support/current/control cli.js' \"$@\"\n",
    );
    expect(() => createInstallPlan({
      homeDirectory: "/Users/test",
      workspaceRoot: "/repo",
      nodePath: "node",
      uid: 501,
      version: "v1",
    })).toThrow(/absolute Node executable/);
  });

  it("rejects uninstall manifests that reach outside installed runtime paths", () => {
    // Break caught: an edited manifest deleting the source Git repository or another user path.
    const home = "/Users/test";
    expect(validateUninstallPaths([
      "/Users/test/Library/Application Support/Codex Feishu Sync/current",
      "/Users/test/Library/LaunchAgents/com.codex-feishu-sync.bridge.plist",
    ], home)).toHaveLength(2);
    expect(() => validateUninstallPaths(["/Users/test/source-repository"], home)).toThrow(/unsafe path/);
  });
});
