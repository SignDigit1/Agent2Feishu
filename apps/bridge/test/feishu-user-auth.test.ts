import { describe, expect, it, vi } from "vitest";

import { KEYCHAIN_SERVICES, type CredentialStore } from "../src/credentials.js";
import {
  FeishuUserAuth,
  UserAuthorizationRequiredError,
  createFeishuAuthorizationUrl,
} from "../src/feishu-user-auth.js";

class MemoryCredentials implements CredentialStore {
  readonly values = new Map<string, Uint8Array>();
  async set(service: string, secret: Uint8Array): Promise<void> { this.values.set(service, secret.slice()); }
  async get(service: string): Promise<Uint8Array | null> { return this.values.get(service)?.slice() ?? null; }
  async delete(service: string): Promise<void> { this.values.delete(service); }
}

function tokenResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 0,
    access_token: "u-access-new",
    refresh_token: "ur-refresh-new",
    expires_in: 7_200,
    refresh_token_expires_in: 2_592_000,
    scope: "im:chat.user_setting:write im:chat im:message im:message.send_as_user offline_access",
    ...overrides,
  };
}

describe("Feishu user authorization", () => {
  it("builds a scoped PKCE authorization URL without the app secret", () => {
    const url = new URL(createFeishuAuthorizationUrl({
      appId: "cli-app",
      redirectUri: "http://127.0.0.1:48121/oauth/callback",
      state: "state-value",
      codeChallenge: "challenge-value",
    }));

    expect(url.origin + url.pathname).toBe("https://accounts.feishu.cn/open-apis/authen/v1/authorize");
    expect(url.searchParams.get("client_id")).toBe("cli-app");
    expect(url.searchParams.has("app_id")).toBe(false);
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("scope")?.split(" ").sort()).toEqual([
      "im:chat",
      "im:chat.user_setting:write",
      "im:message",
      "im:message.send_as_user",
      "offline_access",
    ]);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.href).not.toContain("app-secret");
  });

  it("stores one atomic OAuth bundle after exchanging the authorization code", async () => {
    const store = new MemoryCredentials();
    const requestJson = vi.fn(async () => tokenResponse());
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 1_000, requestJson });

    await auth.exchangeAuthorizationCode({
      code: "authorization-code",
      redirectUri: "http://127.0.0.1:48121/oauth/callback",
      codeVerifier: "verifier",
    });

    expect(requestJson).toHaveBeenCalledWith(
      "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
      expect.objectContaining({
        headers: { "content-type": "application/json; charset=utf-8" },
        body: expect.objectContaining({
          grant_type: "authorization_code",
          client_id: "cli-app",
          client_secret: "app-secret",
          code: "authorization-code",
          code_verifier: "verifier",
        }),
      }),
    );
    expect([...store.values.keys()]).toEqual([KEYCHAIN_SERVICES.userOAuth]);
    expect(Buffer.from(store.values.get(KEYCHAIN_SERVICES.userOAuth)!).toString("utf8")).not.toContain("authorization-code");
  });

  it("refreshes an expired token and atomically stores the rotated refresh token", async () => {
    const store = new MemoryCredentials();
    await store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      accessToken: "u-access-old",
      refreshToken: "ur-refresh-old",
      accessExpiresAt: 1_000,
      refreshExpiresAt: 9_999_999,
      scopes: ["im:chat.user_setting:write", "offline_access"],
    })));
    const requestJson = vi.fn(async () => tokenResponse());
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 2_000, requestJson });

    await expect(auth.getAccessToken()).resolves.toBe("u-access-new");

    expect(requestJson).toHaveBeenCalledWith(
      "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
      expect.objectContaining({ body: expect.objectContaining({ grant_type: "refresh_token", refresh_token: "ur-refresh-old" }) }),
    );
    const saved = Buffer.from(store.values.get(KEYCHAIN_SERVICES.userOAuth)!).toString("utf8");
    expect(saved).toContain("ur-refresh-new");
    expect(saved).not.toContain("ur-refresh-old");
  });

  it("keeps rotating a legacy message grant that predates chat-description access", async () => {
    const store = new MemoryCredentials();
    await store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      accessToken: "u-access-old",
      refreshToken: "ur-refresh-old",
      accessExpiresAt: 1_000,
      refreshExpiresAt: 9_999_999,
      scopes: ["im:chat.user_setting:write", "im:message", "im:message.send_as_user", "offline_access"],
    })));
    const requestJson = vi.fn()
      .mockResolvedValueOnce(tokenResponse({
        scope: "im:chat.user_setting:write im:message im:message.send_as_user offline_access",
      }))
      .mockResolvedValueOnce({ code: 0, data: { message_id: "om-user" } });
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 2_000, requestJson });

    await expect(auth.sendTextMessage("oc-task", "继续", "a".repeat(50))).resolves.toEqual({ messageId: "om-user" });

    const saved = JSON.parse(Buffer.from(store.values.get(KEYCHAIN_SERVICES.userOAuth)!).toString("utf8"));
    expect(saved.refreshToken).toBe("ur-refresh-new");
    expect(saved.scopes).not.toContain("im:chat");
  });

  it("uses the user token to mute only the requested task chat", async () => {
    const store = new MemoryCredentials();
    await store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      accessToken: "u-access-live",
      refreshToken: "ur-refresh-live",
      accessExpiresAt: 9_999_999,
      refreshExpiresAt: 99_999_999,
      scopes: ["im:chat.user_setting:write", "offline_access"],
    })));
    const requestJson = vi.fn(async () => ({ code: 0, msg: "success" }));
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 1_000, requestJson });

    await auth.muteChat("oc-task");

    expect(requestJson).toHaveBeenCalledWith(
      "https://open.feishu.cn/open-apis/im/v1/chat_user_setting/batch_update",
      {
        headers: {
          authorization: "Bearer u-access-live",
          "content-type": "application/json; charset=utf-8",
        },
        body: { chat_settings: [{ chat_id: "oc-task", is_muted: true }] },
      },
    );
  });

  it("sends a desktop message as the authorized Feishu user", async () => {
    // Break caught: desktop input still uses the bot token, so the mirrored
    // message appears to come from Codex instead of the owner.
    const store = new MemoryCredentials();
    await store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      accessToken: "u-access-live",
      refreshToken: "ur-refresh-live",
      accessExpiresAt: 9_999_999,
      refreshExpiresAt: 99_999_999,
      scopes: ["im:chat.user_setting:write", "im:message", "im:message.send_as_user", "offline_access"],
    })));
    const requestJson = vi.fn(async () => ({ code: 0, data: { message_id: "om-user" } }));
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 1_000, requestJson });

    await expect(auth.sendTextMessage("oc-task", "继续", "a".repeat(50))).resolves.toEqual({ messageId: "om-user" });

    expect(requestJson).toHaveBeenCalledWith(
      "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
      {
        headers: {
          authorization: "Bearer u-access-live",
          "content-type": "application/json; charset=utf-8",
        },
        body: {
          receive_id: "oc-task",
          msg_type: "text",
          content: JSON.stringify({ text: "继续" }),
          uuid: "a".repeat(50),
        },
      },
    );
  });

  it("updates a task chat description as the authorized Feishu user", async () => {
    const store = new MemoryCredentials();
    await store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      accessToken: "u-access-live",
      refreshToken: "ur-refresh-live",
      accessExpiresAt: 9_999_999,
      refreshExpiresAt: 99_999_999,
      scopes: ["im:chat", "offline_access"],
    })));
    const requestJson = vi.fn(async () => ({ code: 0, msg: "success" }));
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 1_000, requestJson });

    await auth.updateChatDescription("oc-task", "项目：harness");

    expect(requestJson).toHaveBeenCalledWith(
      "https://open.feishu.cn/open-apis/im/v1/chats/oc-task",
      {
        method: "PUT",
        headers: {
          authorization: "Bearer u-access-live",
          "content-type": "application/json; charset=utf-8",
        },
        body: { description: "项目：harness" },
      },
    );
  });

  it("sends annotated desktop input as a structured rich post", async () => {
    const store = new MemoryCredentials();
    await store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      accessToken: "u-access-live",
      refreshToken: "ur-refresh-live",
      accessExpiresAt: 9_999_999,
      refreshExpiresAt: 99_999_999,
      scopes: ["im:chat.user_setting:write", "im:message", "im:message.send_as_user", "offline_access"],
    })));
    const requestJson = vi.fn(async () => ({ code: 0, data: { message_id: "om-rich-user" } }));
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 1_000, requestJson });
    const text = [
      "↪ 引用",
      "│ 第一段引用",
      "",
      "💬 输入",
      "测试引用 1",
      "",
      "↪ 引用",
      "│ 第二段引用",
      "",
      "💬 输入",
      "测试引用 2",
      "",
      "↪ 引用",
      "│ 第三段引用",
      "",
      "💬 补充输入",
      "额外输入",
    ].join("\n");

    await expect(auth.sendTextMessage("oc-task", text, "b".repeat(50))).resolves.toEqual({ messageId: "om-rich-user" });

    expect(requestJson).toHaveBeenCalledOnce();
    const request = requestJson.mock.calls[0]?.[1];
    expect(request?.body.msg_type).toBe("post");
    expect(JSON.parse(request?.body.content as string)).toEqual({
      zh_cn: {
        title: "",
        content: [[{
          tag: "md",
          text: "**引用 1**\n> 第一段引用\n\n测试引用 1\n\n---\n\n**引用 2**\n> 第二段引用\n\n测试引用 2\n\n---\n\n**引用 3**\n> 第三段引用\n\n---\n\n**补充输入**\n额外输入",
        }]],
      },
    });
  });

  it("fails when Feishu reports that the requested chat was not updated", async () => {
    const store = new MemoryCredentials();
    await store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      accessToken: "u-access-live",
      refreshToken: "ur-refresh-live",
      accessExpiresAt: 9_999_999,
      refreshExpiresAt: 99_999_999,
      scopes: ["im:chat.user_setting:write", "offline_access"],
    })));
    const requestJson = vi.fn(async () => ({
      code: 0,
      msg: "success",
      data: { invalid_ids: [{ id: "oc-task", msg: "not_a_member" }] },
    }));
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret", now: () => 1_000, requestJson });

    await expect(auth.muteChat("oc-task")).rejects.toThrow("Unable to mute Feishu task chat");
  });

  it("fails closed without exposing stored tokens", async () => {
    const store = new MemoryCredentials();
    const auth = new FeishuUserAuth({ store, appId: "cli-app", appSecret: "app-secret" });

    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(UserAuthorizationRequiredError);
    await expect(auth.muteChat("oc-task")).rejects.not.toThrow("app-secret");
  });
});
