import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);

function runNodeWithInput(arguments_: string[], input: string, environment: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_, { env: environment, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
      else reject(new Error(`installed control exited ${code ?? "signal"}: ${Buffer.concat(stderr).toString("utf8")}`));
    });
    child.stdin.end(input);
  });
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

it("does not leak mobile or secret through the built JSON setup launch boundary", async () => {
  // Break caught: serializing JSON setup credentials into process arguments, environment, config, or CLI output.
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");
  await execFileAsync("pnpm", ["--filter", "@codex-feishu/control-cli", "build"], { cwd: workspaceRoot });
  const root = await mkdtemp(path.join(tmpdir(), "codex-feishu-control-private-runtime-"));
  const binDirectory = path.join(root, "bin");
  const helper = path.join(root, "keychain-helper");
  const loader = path.join(root, "lark-loader.mjs");
  const fakeLark = path.join(root, "fake-lark.mjs");
  const installedEntry = path.join(root, "control.js");
  const traceArguments = path.join(root, "child-arguments.log");
  const traceEnvironment = path.join(root, "child-environment.log");
  const fixtureMobile = "+8613812345678";
  const fixtureSecret = "secret-value";
  const payload = JSON.stringify({ appId: "cli-app", appSecret: fixtureSecret, mobile: fixtureMobile });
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
  await writeFile(fakeLark, [
    "export class Client {",
    "  constructor() { this.contact = { user: { batchGetId: async () => ({ code: 0, data: { user_list: [{ user_id: 'ou_owner', status: { is_activated: true } }] } }) } }; }",
    "  async request() { return { code: 0, bot: { open_id: 'ou-bot', activate_status: 2 } }; }",
    "}",
  ].join("\n"), "utf8");
  await writeFile(loader, [
    "export async function resolve(specifier, context, nextResolve) {",
    "  if (specifier === '@larksuiteoapi/node-sdk') return { url: new URL('./fake-lark.mjs', import.meta.url).href, shortCircuit: true };",
    "  return nextResolve(specifier, context);",
    "}",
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

  const argv = ["--experimental-loader", loader, installedEntry, "setup", "--json-stdin"];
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

  expect(JSON.parse(result.stdout)).toEqual({ configured: true });
  for (const artifact of launcherArtifacts) {
    expect(artifact).not.toContain(fixtureMobile);
    expect(artifact).not.toContain(fixtureSecret);
  }
});
