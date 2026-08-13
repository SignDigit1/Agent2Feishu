#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@larksuiteoapi/node-sdk";
import { CredentialManager, KEYCHAIN_SERVICES, KeychainHelperClient, type CredentialStore } from "@codex-feishu/bridge/credentials";

export const CONTROL_COMMANDS = ["setup", "replace-bot", "status", "pause", "resume", "project", "doctor"] as const;
export type ControlCommand = (typeof CONTROL_COMMANDS)[number];

export interface ControlRuntime {
  status(): Promise<unknown>;
  pause(): Promise<unknown>;
  resume(): Promise<unknown>;
  project(projectKey: string): Promise<unknown>;
  doctor(): Promise<unknown>;
}

export async function dispatchControlCommand(argv: string[], runtime: ControlRuntime): Promise<unknown> {
  switch (argv[0]) {
    case "status":
      return runtime.status();
    case "pause":
      return runtime.pause();
    case "resume":
      return runtime.resume();
    case "doctor":
      return runtime.doctor();
    case "project": {
      const projectKey = argv[1]?.trim();
      if (!projectKey) throw new Error("project requires a project reference");
      return runtime.project(projectKey);
    }
    default:
      throw new Error(`Unsupported non-interactive command: ${argv[0] ?? "<missing>"}`);
  }
}

export interface RobotSetupGateway {
  validateCredentials(input: { appId: string; appSecret: string }): Promise<{ botOpenId: string }>;
  confirmOwner(input: { ownerOpenId: string; botOpenId: string }): Promise<boolean>;
  pauseIngress(): Promise<void>;
  resumeIngress(): Promise<void>;
  reconnect(): Promise<void>;
  mappedChatIds(): Promise<string[]>;
  addBotToChat(chatId: string, botAppId: string): Promise<boolean>;
  markAwaitingManualBot(chatId: string): Promise<void>;
  confirmReplacement(input: { botOpenId: string; awaitingManualBot: string[] }): Promise<boolean>;
}

export interface SetupControllerOptions {
  keychain: CredentialStore;
  robot: RobotSetupGateway;
  writeConfig(config: { botOpenId: string }): Promise<void>;
  createInstallNonce?: () => string;
}

export class SetupController {
  readonly #credentials: CredentialManager;
  readonly #robot: RobotSetupGateway;
  readonly #writeConfig: SetupControllerOptions["writeConfig"];
  readonly #createInstallNonce: () => string;

  constructor(options: SetupControllerOptions) {
    this.#credentials = new CredentialManager(options.keychain);
    this.#robot = options.robot;
    this.#writeConfig = options.writeConfig;
    this.#createInstallNonce = options.createInstallNonce ?? randomUUID;
  }

  stageCredentials(input: { appId: string; appSecret: string }): Promise<void> {
    return this.#credentials.stage(input);
  }

  async setup(input: { appId: string; appSecret: string; ownerOpenId: string }): Promise<{ botOpenId: string }> {
    await this.stageCredentials(input);
    try {
      const identity = await this.#robot.validateCredentials({ appId: input.appId, appSecret: input.appSecret });
      if (!(await this.#robot.confirmOwner({ ownerOpenId: input.ownerOpenId, botOpenId: identity.botOpenId }))) {
        throw new Error("Owner confirmation was declined");
      }
      await this.#credentials.promote({ ownerOpenId: input.ownerOpenId, installNonce: this.#createInstallNonce() });
      await this.#writeConfig({ botOpenId: identity.botOpenId });
      return identity;
    } catch (error) {
      await this.#credentials.discardStaged().catch(() => undefined);
      throw error;
    }
  }

  async replaceBot(input: { appId: string; appSecret: string; ownerOpenId: string }): Promise<{ replaced: boolean; awaitingManualBot: string[] }> {
    await this.#robot.pauseIngress();
    let resumed = false;
    try {
      await this.stageCredentials(input);
      const identity = await this.#robot.validateCredentials({ appId: input.appId, appSecret: input.appSecret });
      if (!(await this.#robot.confirmOwner({ ownerOpenId: input.ownerOpenId, botOpenId: identity.botOpenId }))) {
        await this.#credentials.discardStaged();
        return { replaced: false, awaitingManualBot: [] };
      }
      const awaitingManualBot: string[] = [];
      for (const chatId of await this.#robot.mappedChatIds()) {
        if (await this.#robot.addBotToChat(chatId, input.appId)) continue;
        awaitingManualBot.push(chatId);
        await this.#robot.markAwaitingManualBot(chatId);
      }
      if (!(await this.#robot.confirmReplacement({ botOpenId: identity.botOpenId, awaitingManualBot }))) {
        await this.#credentials.discardStaged();
        return { replaced: false, awaitingManualBot };
      }
      await this.#credentials.promote({ ownerOpenId: input.ownerOpenId, installNonce: this.#createInstallNonce() });
      await this.#writeConfig({ botOpenId: identity.botOpenId });
      await this.#robot.reconnect();
      await this.#robot.resumeIngress();
      resumed = true;
      return { replaced: true, awaitingManualBot };
    } finally {
      if (!resumed) await this.#robot.resumeIngress();
    }
  }
}

export interface InstalledSetupOptions {
  applicationSupportDirectory?: string;
  keychain?: CredentialStore;
  prompt?(label: "App ID" | "Owner Open ID"): Promise<string>;
  promptSecret?(): Promise<string>;
  confirm?(input: { ownerOpenId: string; botOpenId: string }): Promise<boolean>;
  requestBotInfo?(credentials: { appId: string; appSecret: string }): Promise<unknown>;
  restart?(): Promise<void>;
}

export async function readInstalledSetupStatus(store: CredentialStore): Promise<{ configured: boolean }> {
  const values = await Promise.all([
    store.get(KEYCHAIN_SERVICES.appId),
    store.get(KEYCHAIN_SERVICES.appSecret),
    store.get(KEYCHAIN_SERVICES.ownerOpenId),
    store.get(KEYCHAIN_SERVICES.installNonce),
  ]);
  return { configured: values.every((value) => value !== null && value.byteLength > 0) };
}

export async function runInstalledSetupJson(text: string, options: InstalledSetupOptions = {}): Promise<{ botOpenId: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid setup request");
  }
  if (!isStrictSetupInput(parsed)) throw new Error("Invalid setup request");
  return runInstalledSetup({
    ...options,
    prompt: async (label) => label === "App ID" ? parsed.appId : parsed.ownerOpenId,
    promptSecret: async () => parsed.appSecret,
    confirm: async () => true,
  });
}

function isStrictSetupInput(value: unknown): value is { appId: string; appSecret: string; ownerOpenId: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "appId,appSecret,ownerOpenId") return false;
  return [record.appId, record.appSecret, record.ownerOpenId].every((field) => typeof field === "string" && field.trim() !== "");
}

export async function runInstalledSetup(options: InstalledSetupOptions = {}): Promise<{ botOpenId: string }> {
  const support = options.applicationSupportDirectory ?? path.join(homedir(), "Library", "Application Support", "Codex Feishu Sync");
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const keychain = options.keychain ?? new KeychainHelperClient(path.resolve(moduleDirectory, "../bin/codex-feishu-keychain"));
  const prompt = options.prompt ?? promptText;
  const appId = (await prompt("App ID")).trim();
  const appSecret = await (options.promptSecret ?? promptHiddenSecret)();
  const ownerOpenId = (await prompt("Owner Open ID")).trim();
  if (!appId || !appSecret || !ownerOpenId) throw new Error("App ID, App Secret, and owner Open ID are required");
  const requestBotInfo = options.requestBotInfo ?? requestOfficialBotInfo;
  const confirm = options.confirm ?? confirmOwnerBinding;
  const controller = new SetupController({
    keychain,
    robot: {
      validateCredentials: async (credentials) => parseBotInfo(await requestBotInfo(credentials)),
      confirmOwner: confirm,
      pauseIngress: async () => undefined,
      resumeIngress: async () => undefined,
      reconnect: async () => undefined,
      mappedChatIds: async () => [],
      addBotToChat: async () => false,
      markAwaitingManualBot: async () => undefined,
      confirmReplacement: async () => false,
    },
    writeConfig: async (config) => {
      await mkdir(support, { recursive: true, mode: 0o700 });
      const temporary = path.join(support, `.config-${randomUUID()}.json`);
      await writeFile(temporary, `${JSON.stringify(config)}\n`, { encoding: "utf8", mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, path.join(support, "config.json"));
    },
  });
  const result = await controller.setup({ appId, appSecret, ownerOpenId });
  await (options.restart ?? restartInstalledBridge)();
  return result;
}

function parseBotInfo(value: unknown): { botOpenId: string } {
  const response = value as { code?: unknown; msg?: unknown; bot?: { open_id?: unknown; activate_status?: unknown } };
  if (response.code !== 0 || typeof response.bot?.open_id !== "string" || response.bot.open_id === "") {
    throw new Error(`Unable to validate Feishu bot credentials${typeof response.msg === "string" ? `: ${response.msg}` : ""}`);
  }
  if (response.bot.activate_status !== 2) throw new Error("Feishu bot is not active in this tenant");
  return { botOpenId: response.bot.open_id };
}

async function requestOfficialBotInfo(credentials: { appId: string; appSecret: string }): Promise<unknown> {
  const client = new Client(credentials);
  return client.request({ method: "GET", url: "https://open.feishu.cn/open-apis/bot/v3/info" });
}

async function promptText(label: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await readline.question(`${label}: `);
  } finally {
    readline.close();
  }
}

async function confirmOwnerBinding(input: { ownerOpenId: string; botOpenId: string }): Promise<boolean> {
  const answer = await promptText(`Bind owner ${input.ownerOpenId} to bot ${input.botOpenId}? [y/N]`);
  return /^(?:y|yes)$/iu.test(answer.trim());
}

async function promptHiddenSecret(): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") return promptText("App Secret");
  process.stdout.write("App Secret: ");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer) => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\r" || character === "\n") return finish();
        if (character === "\u0003") return finish(new Error("Setup cancelled"));
        if (character === "\u007f") value = value.slice(0, -1);
        else value += character;
      }
    };
    process.stdin.on("data", onData);
  });
}

function restartInstalledBridge(): Promise<void> {
  return runCommand("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 0}/com.codex-feishu-sync.bridge`]);
}

function runCommand(executable: string, arguments_: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, { stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`${path.basename(executable)} failed (${code ?? "signal"})`)));
  });
}

export async function main(argv = process.argv.slice(2), runtime?: ControlRuntime): Promise<void> {
  const command = argv[0];
  if (!CONTROL_COMMANDS.includes(command as ControlCommand)) {
    process.stderr.write(`Usage: codex-feishu-ctl <${CONTROL_COMMANDS.join("|")}>\n`);
    process.exitCode = 2;
    return;
  }
  if (command === "setup" || command === "replace-bot") {
    if (command === "setup") {
      const keychain = defaultInstalledKeychain();
      if (argv.includes("--status")) {
        process.stdout.write(`${JSON.stringify(await readInstalledSetupStatus(keychain))}\n`);
        return;
      }
      const result = argv.includes("--json-stdin")
        ? await runInstalledSetupJson(await readBoundedStdin(), { keychain })
        : await runInstalledSetup({ keychain });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    process.stderr.write("replace-bot is not available until the bridge control channel is connected\n");
    process.exitCode = 1;
    return;
  }
  if (!runtime) {
    process.stderr.write("Local bridge control runtime is unavailable\n");
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(await dispatchControlCommand(argv, runtime))}\n`);
}

function defaultInstalledKeychain(): CredentialStore {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  return new KeychainHelperClient(process.env.CODEX_FEISHU_KEYCHAIN_HELPER ?? path.resolve(moduleDirectory, "../bin/codex-feishu-keychain"));
}

function readBoundedStdin(maxBytes = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    process.stdin.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        process.stdin.destroy();
        reject(new Error("Invalid setup request"));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.once("error", () => reject(new Error("Invalid setup request")));
  });
}

const entryPoint = process.argv[1];
if (entryPoint && realpathSync(entryPoint) === realpathSync(fileURLToPath(import.meta.url))) {
  await main().catch(() => {
    process.stderr.write("Unable to configure Codex Feishu Sync. Check the Feishu app settings and try again.\n");
    process.exitCode = 1;
  });
}
