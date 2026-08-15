import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);

function runNodeWithInputResult(arguments_: string[], input: string, environment: NodeJS.ProcessEnv): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_, { env: environment, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({
      code,
      signal,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    }));
    child.stdin.end(input);
  });
}

async function runNodeWithInput(arguments_: string[], input: string, environment: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  const result = await runNodeWithInputResult(arguments_, input, environment);
  if (result.code !== 0) throw new Error(`installed control exited ${result.code ?? result.signal ?? "signal"}: ${result.stderr}`);
  return result;
}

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

  const argv = [installedEntry, "setup", "--status", "--json"];
  const environmentAdditions = { CODEX_FEISHU_KEYCHAIN_HELPER: helper };
  const result = await execFileAsync(process.execPath, argv, {
    env: { ...process.env, ...environmentAdditions },
  });

  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({ configured: false });
});

it("uses real SDK clients without contaminating the built setup JSON protocol or leaking credentials", async () => {
  // Break caught: the SDK default logger writing constructor/request details to stdout or stderr around the one JSON response.
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");
  await execFileAsync("pnpm", ["--filter", "@codex-feishu/control-cli", "build"], { cwd: workspaceRoot });
  const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-private-runtime-"));
  const binDirectory = path.join(root, "bin");
  const helper = path.join(root, "keychain-helper");
  const loader = path.join(root, "lark-loader.mjs");
  const registerLoader = path.join(root, "register-loader.mjs");
  const controlledLark = path.join(root, "controlled-lark.mjs");
  const installedEntry = path.join(root, "control.js");
  const traceArguments = path.join(root, "child-arguments.log");
  const traceEnvironment = path.join(root, "child-environment.log");
  const fixtureMobile = "+8613812345678";
  const fixtureSecret = "secret-value";
  const payload = JSON.stringify({ appId: "cli-app", appSecret: fixtureSecret, mobile: fixtureMobile });
  const sdkEntry = createRequire(path.join(workspaceRoot, "apps/control-cli/package.json")).resolve("@larksuiteoapi/node-sdk");
  await mkdir(binDirectory, { recursive: true });
  await writeFile(helper, [
    "#!/bin/sh",
    "mkdir -p \"$KEYCHAIN_STATE\"",
    "printf '%s\\n' \"$@\" >> \"$TRACE_ARGUMENTS\"",
    "env >> \"$TRACE_ENVIRONMENT\"",
    "case \"$1\" in",
    "  set) cat > \"$KEYCHAIN_STATE/$2\" ;;",
    "  get) if [ -f \"$KEYCHAIN_STATE/$2\" ]; then cat \"$KEYCHAIN_STATE/$2\"; else exit 3; fi ;;",
    "  delete) rm -f \"$KEYCHAIN_STATE/$2\" ;;",
    "esac",
  ].join("\n"), "utf8");
  await writeFile(controlledLark, [
    `import { Client as OfficialClient } from ${JSON.stringify(pathToFileURL(sdkEntry).href)};`,
    "const transport = {",
    "  async post() { return { tenant_access_token: 'fixture-token', expire: 3600 }; },",
    "  async request(options) {",
    "    if (options.url.includes('/bot/v3/info')) return { code: 0, bot: { open_id: 'ou-bot', activate_status: 2 } };",
    "    return { code: 0, data: { user_list: [{ user_id: 'ou_owner', status: { is_activated: true } }] } };",
    "  },",
    "};",
    "export class Client extends OfficialClient {",
    "  constructor(params) { super({ ...params, disableTokenCache: true, httpInstance: transport }); }",
    "}",
  ].join("\n"), "utf8");
  await writeFile(loader, [
    "export async function resolve(specifier, context, nextResolve) {",
    "  if (specifier === '@larksuiteoapi/node-sdk') return { url: new URL('./controlled-lark.mjs', import.meta.url).href, shortCircuit: true };",
    "  return nextResolve(specifier, context);",
    "}",
  ].join("\n"), "utf8");
  await writeFile(registerLoader, [
    "import { register } from 'node:module';",
    "register('./lark-loader.mjs', import.meta.url);",
  ].join("\n"), "utf8");
  await writeFile(path.join(binDirectory, "launchctl"), [
    "#!/bin/sh",
    "printf '%s\\n' \"$@\" >> \"$TRACE_ARGUMENTS\"",
    "env >> \"$TRACE_ENVIRONMENT\"",
    "exit 0",
  ].join("\n"), "utf8");
  await chmod(helper, 0o700);
  await chmod(path.join(binDirectory, "launchctl"), 0o700);
  await symlink(path.join(workspaceRoot, "apps/control-cli/dist/main.js"), installedEntry);

  const argv = ["--import", registerLoader, installedEntry, "setup", "--json-stdin"];
  const environmentAdditions = {
    CODEX_FEISHU_KEYCHAIN_HELPER: helper,
    HOME: root,
    KEYCHAIN_STATE: path.join(root, "keychain-state"),
    TRACE_ARGUMENTS: traceArguments,
    TRACE_ENVIRONMENT: traceEnvironment,
    PATH: `${binDirectory}:${process.env.PATH ?? ""}`,
  };
  const result = await runNodeWithInput(argv, payload, { ...process.env, ...environmentAdditions });
  const configJson = await readFile(path.join(root, "Library", "Application Support", "Codex Feishu Sync", "config.json"), "utf8");
  const launcherArtifacts = [
    JSON.stringify(argv),
    JSON.stringify(environmentAdditions),
    configJson,
    result.stdout,
    result.stderr,
    await readFile(traceArguments, "utf8"),
    await readFile(traceEnvironment, "utf8"),
  ];

  expect(result.stdout).toBe('{"configured":true}\n');
  expect(result.stderr).toBe("");
  for (const artifact of launcherArtifacts) {
    expect(artifact).not.toContain(fixtureMobile);
    expect(artifact).not.toContain(fixtureSecret);
  }
});

it("redacts a real SDK controlled-transport failure in the built setup runtime", async () => {
  // Break caught: SDK request logging echoing the owner mobile or App Secret before the CLI emits its fixed failure.
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");
  await execFileAsync("pnpm", ["--filter", "@codex-feishu/control-cli", "build"], { cwd: workspaceRoot });
  const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-sdk-failure-"));
  const helper = path.join(root, "keychain-helper");
  const loader = path.join(root, "lark-loader.mjs");
  const registerLoader = path.join(root, "register-loader.mjs");
  const controlledLark = path.join(root, "controlled-lark.mjs");
  const installedEntry = path.join(root, "control.js");
  const fixtureMobile = "+8613812345678";
  const fixtureSecret = "Secret-fixture-value";
  const sdkEntry = createRequire(path.join(workspaceRoot, "apps/control-cli/package.json")).resolve("@larksuiteoapi/node-sdk");
  await writeFile(helper, [
    "#!/bin/sh",
    "mkdir -p \"$KEYCHAIN_STATE\"",
    "case \"$1\" in",
    "  set) cat > \"$KEYCHAIN_STATE/$2\" ;;",
    "  get) if [ -f \"$KEYCHAIN_STATE/$2\" ]; then cat \"$KEYCHAIN_STATE/$2\"; else exit 3; fi ;;",
    "  delete) rm -f \"$KEYCHAIN_STATE/$2\" ;;",
    "esac",
  ].join("\n"), "utf8");
  await writeFile(controlledLark, [
    `import { Client as OfficialClient } from ${JSON.stringify(pathToFileURL(sdkEntry).href)};`,
    "const transport = {",
    "  async post() { return { tenant_access_token: 'fixture-token', expire: 3600 }; },",
    "  async request(options) {",
    "    if (options.url.includes('/bot/v3/info')) return { code: 0, bot: { open_id: 'ou-bot', activate_status: 2 } };",
    "    const error = new Error('controlled failure');",
    "    error.config = { data: options.data, app_secret: process.env.FIXTURE_SECRET };",
    "    throw error;",
    "  },",
    "};",
    "export class Client extends OfficialClient {",
    "  constructor(params) { super({ ...params, disableTokenCache: true, httpInstance: transport }); }",
    "}",
  ].join("\n"), "utf8");
  await writeFile(loader, [
    "export async function resolve(specifier, context, nextResolve) {",
    "  if (specifier === '@larksuiteoapi/node-sdk') return { url: new URL('./controlled-lark.mjs', import.meta.url).href, shortCircuit: true };",
    "  return nextResolve(specifier, context);",
    "}",
  ].join("\n"), "utf8");
  await writeFile(registerLoader, "import { register } from 'node:module';\nregister('./lark-loader.mjs', import.meta.url);\n", "utf8");
  await chmod(helper, 0o700);
  await symlink(path.join(workspaceRoot, "apps/control-cli/dist/main.js"), installedEntry);

  const result = await runNodeWithInputResult(
    ["--import", registerLoader, installedEntry, "setup", "--json-stdin"],
    JSON.stringify({ appId: "cli-app", appSecret: fixtureSecret, mobile: fixtureMobile }),
    {
      ...process.env,
      CODEX_FEISHU_KEYCHAIN_HELPER: helper,
      HOME: root,
      KEYCHAIN_STATE: path.join(root, "keychain-state"),
      FIXTURE_SECRET: fixtureSecret,
    },
  );

  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(JSON.parse(result.stderr)).toEqual({
    code: "owner_permission",
    message: "无法查询手机号。请开通 contact:user.id:readonly，并确认通讯录权限范围包含你的账号。",
  });
  for (const output of [result.stdout, result.stderr]) {
    expect(output).not.toContain(fixtureMobile);
    expect(output).not.toContain(fixtureSecret);
  }
});
