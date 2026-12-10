import { KEYCHAIN_SERVICES, type CredentialStore } from "./credentials.js";
import { feishuHttpInstance } from "@codex-feishu/feishu/network";

const TOKEN_URL = "https://open.feishu.cn/open-apis/authen/v2/oauth/token";
const MUTE_URL = "https://open.feishu.cn/open-apis/im/v1/chat_user_setting/batch_update";
const SEND_MESSAGE_URL = "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id";
const AUTHORIZE_URL = "https://accounts.feishu.cn/open-apis/authen/v1/authorize";
const USER_SETTING_SCOPE = "im:chat.user_setting:write";
const CHAT_SCOPE = "im:chat";
const MESSAGE_SCOPE = "im:message";
const SEND_AS_USER_SCOPE = "im:message.send_as_user";
// Keep chat-description access additive. Existing users authorized before that
// feature was introduced must still be able to rotate their message token.
const REQUIRED_SCOPES = [USER_SETTING_SCOPE, MESSAGE_SCOPE, SEND_AS_USER_SCOPE] as const;
const AUTHORIZATION_SCOPES = [...REQUIRED_SCOPES, CHAT_SCOPE] as const;
const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const POST_CONTENT_MAX_BYTES = 30_000;
const QUOTE_HEADER = "↪ 引用\n";
const NEXT_QUOTE = "\n\n↪ 引用\n";
const INPUT_HEADER = "\n\n💬 输入\n";
const EXTRA_INPUT_HEADER = "\n\n💬 补充输入\n";

export interface JsonRequestOptions {
  method?: "POST" | "PUT";
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export type JsonRequest = (url: string, options: JsonRequestOptions) => Promise<unknown>;

interface UserOAuthBundle {
  schemaVersion: 1;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
  scopes: string[];
}

interface FeishuUserAuthOptions {
  store: CredentialStore;
  appId: string;
  appSecret: string;
  now?: () => number;
  requestJson?: JsonRequest;
}

export class UserAuthorizationRequiredError extends Error {
  readonly code = "USER_AUTHORIZATION_REQUIRED";

  constructor() {
    super("Feishu user authorization is required");
    this.name = "UserAuthorizationRequiredError";
  }
}

class FeishuUserApiError extends Error {
  constructor(readonly status: number) {
    super(`Feishu user API request failed (${status})`);
    this.name = "FeishuUserApiError";
  }
}

export function isUserAuthorizationRequiredError(error: unknown): error is UserAuthorizationRequiredError {
  return error instanceof UserAuthorizationRequiredError ||
    (typeof error === "object" && error !== null && "code" in error && error.code === "USER_AUTHORIZATION_REQUIRED");
}

export function createFeishuAuthorizationUrl(input: {
  appId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", input.appId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", `${AUTHORIZATION_SCOPES.join(" ")} offline_access`);
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function positiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function annotatedPostMarkdown(text: string): string | null {
  if (!text.startsWith(QUOTE_HEADER)) return null;
  const extraIndex = text.indexOf(EXTRA_INPUT_HEADER);
  const annotated = extraIndex === -1 ? text : text.slice(0, extraIndex);
  const extraInput = extraIndex === -1 ? "" : text.slice(extraIndex + EXTRA_INPUT_HEADER.length).trim();
  const blocks = annotated.slice(QUOTE_HEADER.length).split(NEXT_QUOTE);
  const sections: string[] = [];

  for (const [index, block] of blocks.entries()) {
    const inputIndex = block.indexOf(INPUT_HEADER);
    if (!block.startsWith("│ ")) return null;
    const reference = block.slice(2, inputIndex === -1 ? undefined : inputIndex).trim();
    const input = inputIndex === -1 ? "" : block.slice(inputIndex + INPUT_HEADER.length).trim();
    if (reference.length === 0) return null;
    const number = index + 1;
    sections.push(`**引用 ${number}**\n> ${reference}${input.length === 0 ? "" : `\n\n${input}`}`);
  }

  if (extraInput.length > 0) sections.push(`**补充输入**\n${extraInput}`);
  return sections.length === 0 ? null : sections.join("\n\n---\n\n");
}

function userMessagePayload(text: string): { msg_type: "text" | "post"; content: string } {
  const markdown = annotatedPostMarkdown(text);
  if (markdown !== null) {
    const content = JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "md", text: markdown }]] } });
    if (Buffer.byteLength(content) <= POST_CONTENT_MAX_BYTES) return { msg_type: "post", content };
  }
  return { msg_type: "text", content: JSON.stringify({ text }) };
}

function parseBundle(value: Uint8Array | null): UserOAuthBundle | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value).toString("utf8"));
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      !nonEmptyString(parsed.accessToken) ||
      !nonEmptyString(parsed.refreshToken) ||
      !positiveNumber(parsed.accessExpiresAt) ||
      !positiveNumber(parsed.refreshExpiresAt) ||
      !Array.isArray(parsed.scopes) ||
      !parsed.scopes.every(nonEmptyString)
    ) return null;
    return parsed as unknown as UserOAuthBundle;
  } catch {
    return null;
  }
}

async function defaultJsonRequest(url: string, options: JsonRequestOptions): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref();
  try {
    const request = {
      url,
      method: options.method ?? "POST",
      headers: options.headers,
      data: options.body,
      timeout: REQUEST_TIMEOUT_MS,
      signal: controller.signal,
    };
    return await feishuHttpInstance.request(request);
  } catch (error) {
    const status = (error as { response?: { status?: unknown } })?.response?.status;
    if (typeof status === "number") throw new FeishuUserApiError(status);
    throw new Error("Feishu user API request failed", { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

export class FeishuUserAuth {
  readonly #store: CredentialStore;
  readonly #appId: string;
  readonly #appSecret: string;
  readonly #now: () => number;
  readonly #requestJson: JsonRequest;
  #refreshing: Promise<string> | undefined;

  constructor(options: FeishuUserAuthOptions) {
    this.#store = options.store;
    this.#appId = options.appId;
    this.#appSecret = options.appSecret;
    this.#now = options.now ?? Date.now;
    this.#requestJson = options.requestJson ?? defaultJsonRequest;
  }

  async hasAuthorization(): Promise<boolean> {
    return parseBundle(await this.#store.get(KEYCHAIN_SERVICES.userOAuth)) !== null;
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<void> {
    const response = await this.#requestJson(TOKEN_URL, {
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        grant_type: "authorization_code",
        client_id: this.#appId,
        client_secret: this.#appSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      },
    });
    await this.#saveTokenResponse(response);
  }

  async getAccessToken(): Promise<string> {
    return this.#accessTokenFor([USER_SETTING_SCOPE]);
  }

  async #accessTokenFor(requiredScopes: readonly string[]): Promise<string> {
    const bundle = parseBundle(await this.#store.get(KEYCHAIN_SERVICES.userOAuth));
    if (bundle === null || requiredScopes.some((scope) => !bundle.scopes.includes(scope))) throw new UserAuthorizationRequiredError();
    if (bundle.accessExpiresAt > this.#now() + REFRESH_SKEW_MS) return bundle.accessToken;
    if (bundle.refreshExpiresAt <= this.#now()) throw new UserAuthorizationRequiredError();
    this.#refreshing ??= this.#refresh(bundle).finally(() => { this.#refreshing = undefined; });
    const accessToken = await this.#refreshing;
    const refreshed = parseBundle(await this.#store.get(KEYCHAIN_SERVICES.userOAuth));
    if (refreshed === null || requiredScopes.some((scope) => !refreshed.scopes.includes(scope))) throw new UserAuthorizationRequiredError();
    return accessToken;
  }

  async muteChat(chatId: string): Promise<void> {
    if (!/^oc_[A-Za-z0-9_-]+$/u.test(chatId) && !/^oc-[A-Za-z0-9_-]+$/u.test(chatId)) {
      throw new Error("Invalid Feishu chat ID");
    }
    const accessToken = await this.getAccessToken();
    const response = await this.#requestJson(MUTE_URL, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: { chat_settings: [{ chat_id: chatId, is_muted: true }] },
    });
    const invalidIds = isRecord(response) && isRecord(response.data) && Array.isArray(response.data.invalid_ids)
      ? response.data.invalid_ids
      : [];
    if (!isRecord(response) || response.code !== 0 || invalidIds.length > 0) {
      throw new Error("Unable to mute Feishu task chat");
    }
  }

  async sendTextMessage(chatId: string, text: string, uuid: string): Promise<{ messageId: string }> {
    if (!/^oc_[A-Za-z0-9_-]+$/u.test(chatId) && !/^oc-[A-Za-z0-9_-]+$/u.test(chatId)) {
      throw new Error("Invalid Feishu chat ID");
    }
    const accessToken = await this.#accessTokenFor([MESSAGE_SCOPE, SEND_AS_USER_SCOPE]);
    const payload = userMessagePayload(text);
    const response = await this.#requestJson(SEND_MESSAGE_URL, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: {
        receive_id: chatId,
        msg_type: payload.msg_type,
        content: payload.content,
        uuid,
      },
    });
    const messageId = isRecord(response) && isRecord(response.data) ? response.data.message_id : undefined;
    if (isRecord(response) && response.code === 0 && nonEmptyString(messageId)) return { messageId };
    throw new Error("Unable to send Feishu message as the authorized user");
  }

  async updateChatDescription(chatId: string, description: string): Promise<void> {
    if (!/^oc_[A-Za-z0-9_-]+$/u.test(chatId) && !/^oc-[A-Za-z0-9_-]+$/u.test(chatId)) {
      throw new Error("Invalid Feishu chat ID");
    }
    const accessToken = await this.#accessTokenFor([CHAT_SCOPE]);
    const response = await this.#requestJson(
      `https://open.feishu.cn/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: { description },
      },
    );
    if (!isRecord(response) || response.code !== 0) throw new Error("Unable to update Feishu task chat description");
  }

  async #refresh(bundle: UserOAuthBundle): Promise<string> {
    try {
      const response = await this.#requestJson(TOKEN_URL, {
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          grant_type: "refresh_token",
          client_id: this.#appId,
          client_secret: this.#appSecret,
          refresh_token: bundle.refreshToken,
        },
      });
      return (await this.#saveTokenResponse(response)).accessToken;
    } catch (error) {
      // Invalid or already-rotated refresh tokens cannot recover by retrying.
      // Convert them to a stable signal so the outbound path can notify once
      // through the bot instead of silently dropping every desktop input.
      if (error instanceof FeishuUserApiError && [400, 401, 403].includes(error.status)) {
        throw new UserAuthorizationRequiredError();
      }
      throw error;
    }
  }

  async #saveTokenResponse(response: unknown): Promise<UserOAuthBundle> {
    if (
      !isRecord(response) ||
      response.code !== 0 ||
      !nonEmptyString(response.access_token) ||
      !nonEmptyString(response.refresh_token) ||
      !positiveNumber(response.expires_in) ||
      !positiveNumber(response.refresh_token_expires_in) ||
      !nonEmptyString(response.scope)
    ) throw new Error("Unable to authorize Feishu notification settings");
    const scopes = response.scope.split(/\s+/u).filter(Boolean);
    if (REQUIRED_SCOPES.some((scope) => !scopes.includes(scope))) throw new Error("Required Feishu user permissions were not granted");
    const now = this.#now();
    const bundle: UserOAuthBundle = {
      schemaVersion: 1,
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      accessExpiresAt: now + response.expires_in * 1_000,
      refreshExpiresAt: now + response.refresh_token_expires_in * 1_000,
      scopes,
    };
    await this.#store.set(KEYCHAIN_SERVICES.userOAuth, Buffer.from(JSON.stringify(bundle), "utf8"));
    return bundle;
  }
}
