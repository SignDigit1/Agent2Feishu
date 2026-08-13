#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import { CredentialManager, type CredentialStore } from "@codex-feishu/bridge/credentials";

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

export async function main(argv = process.argv.slice(2), runtime?: ControlRuntime): Promise<void> {
  const command = argv[0];
  if (!CONTROL_COMMANDS.includes(command as ControlCommand)) {
    process.stderr.write(`Usage: codex-feishu-ctl <${CONTROL_COMMANDS.join("|")}>\n`);
    process.exitCode = 2;
    return;
  }
  if (command === "setup" || command === "replace-bot") {
    process.stderr.write(`${command} requires the interactive installer runtime\n`);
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

const entryPoint = process.argv[1];
if (entryPoint && pathToFileURL(entryPoint).href === import.meta.url) await main();
