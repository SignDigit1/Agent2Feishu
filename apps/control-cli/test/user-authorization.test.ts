import { describe, expect, it, vi } from "vitest";
import { Agent, get } from "node:http";
import { createServer } from "node:net";

import { KEYCHAIN_SERVICES, type CredentialStore } from "@codex-feishu/bridge/credentials";
import { receiveLoopbackAuthorizationCode, runInstalledUserAuthorization } from "../src/main.js";

class MemoryCredentials implements CredentialStore {
  readonly values = new Map<string, Uint8Array>([
    [KEYCHAIN_SERVICES.appId, Buffer.from("cli-app")],
    [KEYCHAIN_SERVICES.appSecret, Buffer.from("app-secret")],
    [KEYCHAIN_SERVICES.ownerOpenId, Buffer.from("ou-owner")],
    [KEYCHAIN_SERVICES.installNonce, Buffer.from("nonce")],
  ]);
  async set(service: string, secret: Uint8Array): Promise<void> { this.values.set(service, secret.slice()); }
  async get(service: string): Promise<Uint8Array | null> { return this.values.get(service)?.slice() ?? null; }
  async delete(service: string): Promise<void> { this.values.delete(service); }
}

describe("installed Feishu user authorization", () => {
  it("returns the code without waiting for a browser keep-alive connection", async () => {
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const address = reservation.address() as { port: number };
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const redirectUri = `http://127.0.0.1:${address.port}/oauth/callback`;
    const agent = new Agent({ keepAlive: true });
    let responseFinished!: Promise<void>;
    try {
      const code = await receiveLoopbackAuthorizationCode({
        authorizationUrl: "https://accounts.feishu.cn/authorize", redirectUri, state: "test-state",
      }, async () => {
        responseFinished = new Promise<void>((resolve, reject) => {
          get(`${redirectUri}?state=test-state&code=test-code`, { agent }, (response) => {
            expect(response.headers.connection).toBe("close");
            response.resume();
            response.on("end", resolve);
          }).on("error", reject);
        });
      });
      expect(code).toBe("test-code");
      await responseFinished;
    } finally {
      agent.destroy();
    }
  });
  it("opens the scoped authorization flow, stores the token in Keychain, and restarts", async () => {
    const keychain = new MemoryCredentials();
    const restart = vi.fn(async () => undefined);
    const receiveAuthorizationCode = vi.fn(async (input: { authorizationUrl: string; state: string }) => {
      const url = new URL(input.authorizationUrl);
      expect(url.searchParams.get("state")).toBe(input.state);
      expect(url.searchParams.get("scope")).toContain("im:chat.user_setting:write");
      expect(input.authorizationUrl).not.toContain("app-secret");
      return "authorization-code";
    });
    const requestJson = vi.fn(async () => ({
      code: 0,
      access_token: "u-access",
      refresh_token: "ur-refresh",
      expires_in: 7_200,
      refresh_token_expires_in: 2_592_000,
      scope: "im:chat.user_setting:write im:chat im:message im:message.send_as_user offline_access",
    }));

    await expect(runInstalledUserAuthorization({
      keychain,
      restart,
      receiveAuthorizationCode,
      requestJson,
    })).resolves.toEqual({ authorized: true });

    expect(receiveAuthorizationCode).toHaveBeenCalledOnce();
    expect(requestJson).toHaveBeenCalledOnce();
    expect(keychain.values.has(KEYCHAIN_SERVICES.userOAuth)).toBe(true);
    expect(restart).toHaveBeenCalledOnce();
  });
});
