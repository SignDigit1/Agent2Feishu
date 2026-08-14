import { spawn } from "node:child_process";

export const KEYCHAIN_SERVICES = {
  appId: "com.codex-feishu-sync.app-id",
  appSecret: "com.codex-feishu-sync.app-secret",
  ownerOpenId: "com.codex-feishu-sync.owner-open-id",
  installNonce: "com.codex-feishu-sync.install-nonce",
  stagedAppId: "com.codex-feishu-sync.staged-app-id",
  stagedAppSecret: "com.codex-feishu-sync.staged-app-secret",
  userOAuth: "com.codex-feishu-sync.user-oauth",
} as const;

const DEFAULT_ACCOUNT = "default";

export interface CredentialStore {
  set(service: string, secret: Uint8Array): Promise<void>;
  get(service: string): Promise<Uint8Array | null>;
  delete(service: string): Promise<void>;
}

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  ownerOpenId: string;
  installNonce: string;
}

export class KeychainHelperClient implements CredentialStore {
  constructor(private readonly executable = "codex-feishu-keychain") {}

  set(service: string, secret: Uint8Array): Promise<void> {
    return this.#run("set", service, secret).then(() => undefined);
  }

  get(service: string): Promise<Uint8Array | null> {
    return this.#run("get", service).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "KEYCHAIN_NOT_FOUND") return null;
      throw error;
    });
  }

  delete(service: string): Promise<void> {
    return this.#run("delete", service).then(() => undefined);
  }

  #run(command: "set" | "get" | "delete", service: string, input?: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, [command, service, DEFAULT_ACCOUNT], { stdio: ["pipe", "pipe", "pipe"] });
      const stdout: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.resume();
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(Buffer.concat(stdout));
        else reject(Object.assign(new Error("Keychain helper failed"), { code: code === 3 ? "KEYCHAIN_NOT_FOUND" : "KEYCHAIN_FAILED" }));
      });
      if (input === undefined) child.stdin.end();
      else child.stdin.end(Buffer.from(input));
    });
  }
}

function encode(value: string): Uint8Array {
  return Buffer.from(value, "utf8");
}

function decode(value: Uint8Array | null, name: string): string {
  if (value === null) throw new Error(`Missing ${name} credential`);
  return Buffer.from(value).toString("utf8");
}

export class CredentialManager {
  constructor(private readonly store: CredentialStore) {}

  async stage(input: { appId: string; appSecret: string }): Promise<void> {
    await this.store.set(KEYCHAIN_SERVICES.stagedAppId, encode(input.appId));
    try {
      await this.store.set(KEYCHAIN_SERVICES.stagedAppSecret, encode(input.appSecret));
    } catch (error) {
      await this.store.delete(KEYCHAIN_SERVICES.stagedAppId).catch(() => undefined);
      throw error;
    }
  }

  async promote(input: { ownerOpenId: string; installNonce: string }): Promise<void> {
    const appId = decode(await this.store.get(KEYCHAIN_SERVICES.stagedAppId), "staged App ID");
    const appSecret = decode(await this.store.get(KEYCHAIN_SERVICES.stagedAppSecret), "staged App Secret");
    await this.store.set(KEYCHAIN_SERVICES.appId, encode(appId));
    await this.store.set(KEYCHAIN_SERVICES.appSecret, encode(appSecret));
    await this.store.set(KEYCHAIN_SERVICES.ownerOpenId, encode(input.ownerOpenId));
    await this.store.set(KEYCHAIN_SERVICES.installNonce, encode(input.installNonce));
    await this.discardStaged();
  }

  async discardStaged(): Promise<void> {
    await Promise.all([
      this.store.delete(KEYCHAIN_SERVICES.stagedAppId),
      this.store.delete(KEYCHAIN_SERVICES.stagedAppSecret),
    ]);
  }

  async readActive(): Promise<FeishuCredentials> {
    return {
      appId: decode(await this.store.get(KEYCHAIN_SERVICES.appId), "App ID"),
      appSecret: decode(await this.store.get(KEYCHAIN_SERVICES.appSecret), "App Secret"),
      ownerOpenId: decode(await this.store.get(KEYCHAIN_SERVICES.ownerOpenId), "owner Open ID"),
      installNonce: decode(await this.store.get(KEYCHAIN_SERVICES.installNonce), "installation nonce"),
    };
  }
}
