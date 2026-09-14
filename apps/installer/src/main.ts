#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const BRIDGE_LABEL = "com.codex-feishu-sync.bridge";
const MENU_LABEL = "com.codex-feishu-sync.menu";
const APP_BUNDLE_IDENTIFIER = "com.codex-feishu-sync.app";
const APP_NAME = "Codex Feishu Sync";

export interface LaunchAgentInput {
  label: string;
  programArguments: string[];
  stdoutPath: string;
  stderrPath: string;
  keepAlive: boolean;
}

export interface InstallContext {
  homeDirectory: string;
  workspaceRoot: string;
  nodePath: string;
  uid: number;
  version: string;
}

export interface InstallAction {
  type:
    | "build-typescript"
    | "build-swift"
    | "validate-plugin"
    | "publish-runtime"
    | "write-wrapper"
    | "write-launch-agent"
    | "launchctl-bootstrap"
    | "launchctl-kickstart"
    | "write-uninstall-manifest";
  path?: string;
  label?: string;
  arguments?: string[];
}

export interface InstallPlan {
  version: string;
  applicationSupportDirectory: string;
  stagingDirectory: string;
  versionDirectory: string;
  currentLink: string;
  manifestPath: string;
  bridgePlistPath: string;
  menuPlistPath: string;
  actions: InstallAction[];
}

export function runtimeArtifactPaths(workspaceRoot: string): {
  bridge: string;
  bridgeLauncher: string;
  hook: string;
  control: string;
  menu: string;
  keychain: string;
  uiSender: string;
} {
  return {
    bridge: path.join(workspaceRoot, "apps", "bridge", "dist", "main.js"),
    bridgeLauncher: path.join(workspaceRoot, "apps", "macos", ".build", "release", "CodexFeishuBridge"),
    hook: path.join(workspaceRoot, "apps", "hook-client", "dist", "main.js"),
    control: path.join(workspaceRoot, "apps", "control-cli", "dist", "main.js"),
    menu: path.join(workspaceRoot, "apps", "macos", ".build", "release", "CodexFeishuMenu"),
    keychain: path.join(workspaceRoot, "apps", "macos", ".build", "release", "codex-feishu-keychain"),
    uiSender: path.join(workspaceRoot, "apps", "macos", ".build", "release", "codex-feishu-ui-send"),
  };
}

export function installedRuntimePath(currentLink: string): string {
  if (!path.isAbsolute(currentLink)) throw new Error("Runtime path must be absolute");
  return path.join(currentLink, "bin", "Codex Feishu Sync Runtime");
}

export function codexFeishuAppBundlePath(currentLink: string): string {
  if (!path.isAbsolute(currentLink)) throw new Error("App bundle path must be absolute");
  return path.join(currentLink, "app", `${APP_NAME}.app`);
}

export function codexFeishuAppExecutablePath(currentLink: string): string {
  return path.join(codexFeishuAppBundlePath(currentLink), "Contents", "MacOS", APP_NAME);
}

export function bridgeLaunchArguments(currentLink: string): string[] {
  if (!path.isAbsolute(currentLink)) throw new Error("Bridge launch paths must be absolute");
  return [
    codexFeishuAppExecutablePath(currentLink),
    installedRuntimePath(currentLink),
    path.join(currentLink, "js", "bridge.cjs"),
  ];
}

export function renderMacOSAppInfoPlist(version: string): string {
  const escapedVersion = escapeXml(version);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${APP_BUNDLE_IDENTIFIER}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapedVersion}</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSDesktopFolderUsageDescription</key>
  <string>用于在飞书远程操作任务时访问桌面中的项目文件。</string>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>用于在飞书远程操作任务时访问文稿中的项目文件。</string>
  <key>NSDownloadsFolderUsageDescription</key>
  <string>用于在飞书远程操作任务时访问下载目录中的项目文件。</string>
</dict>
</plist>
`;
}

export function codeSigningIdentityFromSecurityOutput(output: string): string | null {
  return output.match(/^\s*\d+\)\s+([A-F0-9]{40})\s+"Apple Development:/mu)?.[1] ?? null;
}

export function resolveSqliteNativeArtifact(workspaceRoot: string): string {
  const requireFromCore = createRequire(path.join(workspaceRoot, "packages", "core", "package.json"));
  const moduleEntry = requireFromCore.resolve("better-sqlite3");
  return path.resolve(path.dirname(moduleEntry), "../build/Release/better_sqlite3.node");
}

export function bridgeBundleArguments(): string[] {
  return [
    "exec", "tsup", "apps/bridge/src/main.ts", "--format", "cjs", "--platform", "node",
    "--out-dir", "apps/bridge/dist", "--clean", "--external", "better-sqlite3",
  ];
}

export function renderLaunchAgent(input: LaunchAgentInput): string {
  if (input.programArguments.length === 0 || input.programArguments.some((argument) => !path.isAbsolute(argument))) {
    throw new Error("LaunchAgent program arguments must be absolute paths");
  }
  const argumentsXml = input.programArguments.map((argument) => `    <string>${escapeXml(argument)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argumentsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <${input.keepAlive ? "true" : "false"}/>
  <key>StandardOutPath</key>
  <string>${escapeXml(input.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(input.stderrPath)}</string>
</dict>
</plist>
`;
}

export function renderNodeWrapper(nodePath: string, entryPath: string): string {
  if (!path.isAbsolute(nodePath) || !path.isAbsolute(entryPath)) throw new Error("Wrapper paths must be absolute");
  return `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(entryPath)} \"$@\"\n`;
}

export function createInstallPlan(context: InstallContext): InstallPlan {
  if (!path.isAbsolute(context.nodePath)) throw new Error("Installer requires an absolute Node executable");
  if (!path.isAbsolute(context.homeDirectory) || !path.isAbsolute(context.workspaceRoot)) {
    throw new Error("Installer paths must be absolute");
  }
  const applicationSupportDirectory = path.join(context.homeDirectory, "Library", "Application Support", "Codex Feishu Sync");
  const versionsDirectory = path.join(applicationSupportDirectory, "versions");
  const versionDirectory = path.join(versionsDirectory, context.version);
  const stagingDirectory = path.join(versionsDirectory, `.staging-${context.version}`);
  const currentLink = path.join(applicationSupportDirectory, "current");
  const binDirectory = path.join(applicationSupportDirectory, "bin");
  const logsDirectory = path.join(applicationSupportDirectory, "logs");
  const launchAgentsDirectory = path.join(context.homeDirectory, "Library", "LaunchAgents");
  const bridgePlistPath = path.join(launchAgentsDirectory, `${BRIDGE_LABEL}.plist`);
  const menuPlistPath = path.join(launchAgentsDirectory, `${MENU_LABEL}.plist`);
  const manifestPath = path.join(applicationSupportDirectory, "install-manifest.json");
  const bridgeWrapper = path.join(binDirectory, "codex-feishu-bridge");
  const hookWrapper = path.join(binDirectory, "codex-feishu-hook");
  const controlWrapper = path.join(binDirectory, "codex-feishu-ctl");
  const menuExecutable = path.join(currentLink, "bin", "CodexFeishuMenu");
  return {
    version: context.version,
    applicationSupportDirectory,
    stagingDirectory,
    versionDirectory,
    currentLink,
    manifestPath,
    bridgePlistPath,
    menuPlistPath,
    actions: [
      { type: "build-typescript", path: context.workspaceRoot },
      { type: "build-swift", path: path.join(context.workspaceRoot, "apps", "macos") },
      { type: "validate-plugin", path: path.join(context.workspaceRoot, "plugins", "codex-feishu-sync") },
      { type: "publish-runtime", path: versionDirectory },
      { type: "write-wrapper", path: bridgeWrapper },
      { type: "write-wrapper", path: hookWrapper },
      { type: "write-wrapper", path: controlWrapper },
      { type: "write-launch-agent", path: bridgePlistPath },
      { type: "write-launch-agent", path: menuPlistPath },
      { type: "launchctl-bootstrap", label: BRIDGE_LABEL, arguments: ["launchctl", "bootstrap", `gui/${context.uid}`, bridgePlistPath] },
      { type: "launchctl-kickstart", label: BRIDGE_LABEL, arguments: ["launchctl", "kickstart", "-k", `gui/${context.uid}/${BRIDGE_LABEL}`] },
      { type: "launchctl-bootstrap", label: MENU_LABEL, arguments: ["launchctl", "bootstrap", `gui/${context.uid}`, menuPlistPath] },
      { type: "launchctl-kickstart", label: MENU_LABEL, arguments: ["launchctl", "kickstart", "-k", `gui/${context.uid}/${MENU_LABEL}`] },
      { type: "write-uninstall-manifest", path: manifestPath },
    ],
  };
}

export async function publishStagedRuntime(input: {
  stagingDirectory: string;
  versionDirectory: string;
  currentLink: string;
}): Promise<void> {
  await mkdir(path.dirname(input.versionDirectory), { recursive: true, mode: 0o700 });
  await rename(input.stagingDirectory, input.versionDirectory);
  const temporaryLink = `${input.currentLink}.next-${randomUUID()}`;
  try {
    await symlink(input.versionDirectory, temporaryLink);
    await rename(temporaryLink, input.currentLink);
  } finally {
    await rm(temporaryLink, { force: true });
  }
}

async function install(plan: InstallPlan, context: InstallContext): Promise<void> {
  await mkdir(plan.applicationSupportDirectory, { recursive: true, mode: 0o700 });
  await rm(plan.stagingDirectory, { recursive: true, force: true });
  await run("pnpm", ["build"], context.workspaceRoot);
  await run("pnpm", bridgeBundleArguments(), context.workspaceRoot);
  await run("swift", ["build", "-c", "release", "--package-path", path.join(context.workspaceRoot, "apps", "macos")], context.workspaceRoot);
  await run("pnpm", ["validate:plugin"], context.workspaceRoot);
  await run("pnpm", ["--filter", "@codex-feishu/bridge", "deploy", "--prod", plan.stagingDirectory], context.workspaceRoot);
  await mkdir(path.join(plan.stagingDirectory, "bin"), { recursive: true, mode: 0o700 });
  await mkdir(path.join(plan.stagingDirectory, "js"), { recursive: true, mode: 0o700 });
  const appBundle = codexFeishuAppBundlePath(plan.stagingDirectory);
  const appExecutable = codexFeishuAppExecutablePath(plan.stagingDirectory);
  await mkdir(path.dirname(appExecutable), { recursive: true, mode: 0o700 });

  const artifacts = runtimeArtifactPaths(context.workspaceRoot);
  await copyRuntimeArtifact(artifacts.bridge, path.join(plan.stagingDirectory, "js", "bridge.cjs"));
  await copyRuntimeArtifact(context.nodePath, path.join(plan.stagingDirectory, "bin", "Codex Feishu Sync Runtime"), 0o700);
  await copyRuntimeArtifact(artifacts.hook, path.join(plan.stagingDirectory, "js", "hook.js"));
  await copyRuntimeArtifact(artifacts.control, path.join(plan.stagingDirectory, "js", "control.js"));
  await copyRuntimeArtifact(artifacts.menu, appExecutable, 0o700);
  await writeFile(path.join(appBundle, "Contents", "Info.plist"), renderMacOSAppInfoPlist("0.1.0"), { encoding: "utf8", mode: 0o600 });
  const signingIdentity = process.env.CODEX_FEISHU_CODESIGN_IDENTITY?.trim() ||
    codeSigningIdentityFromSecurityOutput(await runCapture("security", ["find-identity", "-v", "-p", "codesigning"], context.workspaceRoot));
  if (signingIdentity === null || signingIdentity.length === 0) {
    throw new Error("A stable Apple Development code-signing identity is required for persistent macOS folder permissions");
  }
  await run("codesign", ["--force", "--options", "runtime", "--timestamp=none", "--sign", signingIdentity, appBundle], context.workspaceRoot);
  await run("codesign", ["--verify", "--strict", appBundle], context.workspaceRoot);
  await copyRuntimeArtifact(artifacts.keychain, path.join(plan.stagingDirectory, "bin", "codex-feishu-keychain"), 0o700);
  await copyRuntimeArtifact(artifacts.uiSender, path.join(plan.stagingDirectory, "bin", "codex-feishu-ui-send"), 0o700);
  await publishStagedRuntime(plan);

  const binDirectory = path.join(plan.applicationSupportDirectory, "bin");
  const logsDirectory = path.join(plan.applicationSupportDirectory, "logs");
  await mkdir(binDirectory, { recursive: true, mode: 0o700 });
  await mkdir(logsDirectory, { recursive: true, mode: 0o700 });
  const runtimePath = installedRuntimePath(plan.currentLink);
  await writeExecutable(path.join(binDirectory, "codex-feishu-bridge"), renderNodeWrapper(runtimePath, path.join(plan.currentLink, "js", "bridge.cjs")));
  await writeExecutable(path.join(binDirectory, "codex-feishu-hook"), renderNodeWrapper(runtimePath, path.join(plan.currentLink, "js", "hook.js")));
  await writeExecutable(path.join(binDirectory, "codex-feishu-ctl"), renderNodeWrapper(runtimePath, path.join(plan.currentLink, "js", "control.js")));
  await copyRuntimeArtifact(artifacts.uiSender, path.join(binDirectory, "codex-feishu-ui-send"), 0o700);

  const bridgePlist = renderLaunchAgent({
    label: BRIDGE_LABEL,
    programArguments: bridgeLaunchArguments(plan.currentLink),
    stdoutPath: path.join(logsDirectory, "bridge.log"),
    stderrPath: path.join(logsDirectory, "bridge.error.log"),
    keepAlive: true,
  });
  const menuPlist = renderLaunchAgent({
    label: MENU_LABEL,
    programArguments: [codexFeishuAppExecutablePath(plan.currentLink)],
    stdoutPath: path.join(logsDirectory, "menu.log"),
    stderrPath: path.join(logsDirectory, "menu.error.log"),
    keepAlive: false,
  });
  await mkdir(path.dirname(plan.bridgePlistPath), { recursive: true });
  await writeFile(plan.bridgePlistPath, bridgePlist, { encoding: "utf8", mode: 0o600 });
  await writeFile(plan.menuPlistPath, menuPlist, { encoding: "utf8", mode: 0o600 });
  await writeFile(plan.manifestPath, `${JSON.stringify({
    version: plan.version,
    paths: [plan.bridgePlistPath, plan.menuPlistPath, binDirectory, plan.currentLink, plan.versionDirectory, plan.manifestPath],
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await Promise.allSettled([
    run("launchctl", ["bootout", `gui/${context.uid}/${BRIDGE_LABEL}`], context.workspaceRoot),
    run("launchctl", ["bootout", `gui/${context.uid}/${MENU_LABEL}`], context.workspaceRoot),
  ]);
  await runWithRetry("launchctl", ["bootstrap", `gui/${context.uid}`, plan.bridgePlistPath], context.workspaceRoot);
  await run("launchctl", ["kickstart", "-k", `gui/${context.uid}/${BRIDGE_LABEL}`], context.workspaceRoot);
  await runWithRetry("launchctl", ["bootstrap", `gui/${context.uid}`, plan.menuPlistPath], context.workspaceRoot);
  await run("launchctl", ["kickstart", "-k", `gui/${context.uid}/${MENU_LABEL}`], context.workspaceRoot);
}

export async function uninstall(context: Pick<InstallContext, "homeDirectory" | "uid">): Promise<void> {
  const support = path.join(context.homeDirectory, "Library", "Application Support", "Codex Feishu Sync");
  const manifestPath = path.join(support, "install-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { paths?: unknown };
  if (!Array.isArray(manifest.paths) || manifest.paths.some((value) => typeof value !== "string")) throw new Error("Invalid uninstall manifest");
  await Promise.allSettled([
    run("launchctl", ["bootout", `gui/${context.uid}/${BRIDGE_LABEL}`], support),
    run("launchctl", ["bootout", `gui/${context.uid}/${MENU_LABEL}`], support),
  ]);
  for (const resolved of validateUninstallPaths(manifest.paths, context.homeDirectory)) {
    await rm(resolved, { recursive: true, force: true });
  }
}

export function validateUninstallPaths(values: string[], homeDirectory: string): string[] {
  const support = path.resolve(homeDirectory, "Library", "Application Support", "Codex Feishu Sync");
  const supportPrefix = `${support}${path.sep}`;
  const launchAgents = path.resolve(homeDirectory, "Library", "LaunchAgents");
  const allowedLaunchAgents = new Set([
    path.join(launchAgents, `${BRIDGE_LABEL}.plist`),
    path.join(launchAgents, `${MENU_LABEL}.plist`),
  ]);
  return values.map((value) => {
    if (!path.isAbsolute(value)) throw new Error("Uninstall manifest contains an unsafe path");
    const resolved = path.resolve(value);
    if (!`${resolved}${path.sep}`.startsWith(supportPrefix) && !allowedLaunchAgents.has(resolved)) {
      throw new Error("Uninstall manifest contains an unsafe path");
    }
    return resolved;
  });
}

export async function main(argv = process.argv.slice(2), supplied?: Partial<InstallContext>): Promise<void> {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const workspaceRoot = supplied?.workspaceRoot ?? path.resolve(moduleDirectory, "../../..");
  const context: InstallContext = {
    homeDirectory: supplied?.homeDirectory ?? homedir(),
    workspaceRoot,
    nodePath: supplied?.nodePath ?? process.execPath,
    uid: supplied?.uid ?? process.getuid?.() ?? 0,
    version: supplied?.version ?? `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`,
  };
  if (argv[0] === "uninstall") {
    await uninstall(context);
    return;
  }
  const plan = createInstallPlan(context);
  const outputIndex = argv.indexOf("--output");
  const outputPath = outputIndex === -1 ? undefined : argv[outputIndex + 1];
  if (argv.includes("--dry-run")) {
    const serialized = `${JSON.stringify(plan, null, 2)}\n`;
    if (outputPath) await writeFile(outputPath, serialized, "utf8");
    else process.stdout.write(serialized);
    return;
  }
  await install(plan, context);
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function shellQuote(value: string): string {
  if (value.includes("\0") || value.includes("\n")) throw new Error("Invalid wrapper path");
  return `'${value.replaceAll("'", `'\"'\"'`)}'`;
}

async function copyRuntimeArtifact(source: string, destination: string, mode = 0o600): Promise<void> {
  await copyFile(source, destination);
  await chmod(destination, mode);
}

async function writeExecutable(destination: string, contents: string): Promise<void> {
  await writeFile(destination, contents, { encoding: "utf8", mode: 0o700 });
  await chmod(destination, 0o700);
}

function run(executable: string, arguments_: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, { cwd, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`${path.basename(executable)} failed (${code ?? "signal"})`)));
  });
}

async function runWithRetry(executable: string, arguments_: string[], cwd: string, attempts = 5): Promise<void> {
  let failure: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await runCapture(executable, arguments_, cwd);
      return;
    } catch (error) {
      failure = error;
      if (attempt < attempts) await new Promise<void>((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
  throw failure;
}

function runCapture(executable: string, arguments_: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => code === 0
      ? resolve(Buffer.concat(stdout).toString("utf8"))
      : reject(new Error(`${path.basename(executable)} failed (${code ?? "signal"}): ${Buffer.concat(stderr).toString("utf8").trim()}`)));
  });
}

const entryPoint = process.argv[1];
if (entryPoint && pathToFileURL(entryPoint).href === import.meta.url) {
  await main();
}
