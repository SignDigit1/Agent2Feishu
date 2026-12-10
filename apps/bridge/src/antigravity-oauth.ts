#!/usr/bin/env node

import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

import {
  AntigravityFileCredentialStore,
  antigravityRuntimePaths,
  readAntigravityBridgeConfig,
} from "./antigravity-runtime.js";
import { createFeishuAuthorizationUrl, FeishuUserAuth } from "./feishu-user-auth.js";

export const ANTIGRAVITY_OAUTH_PORT = 48122;
export const ANTIGRAVITY_OAUTH_REDIRECT_URI = `http://127.0.0.1:${ANTIGRAVITY_OAUTH_PORT}/oauth/callback`;

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function openBrowser(url: string): void {
  if (process.platform !== "darwin") return;
  const child = spawn("/usr/bin/open", [url], { stdio: "ignore", detached: true });
  child.unref();
}

export async function runAntigravityUserOAuth(options: {
  port?: number;
  openInBrowser?: boolean;
  timeoutMs?: number;
} = {}): Promise<void> {
  const port = options.port ?? ANTIGRAVITY_OAUTH_PORT;
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const paths = antigravityRuntimePaths();
  const config = await readAntigravityBridgeConfig(paths);
  const store = new AntigravityFileCredentialStore(paths);
  const userAuth = new FeishuUserAuth({
    store,
    appId: config.appId,
    appSecret: config.appSecret,
  });

  const state = base64Url(randomBytes(24));
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());
  const authUrl = createFeishuAuthorizationUrl({
    appId: config.appId,
    redirectUri,
    state,
    codeChallenge,
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
        if (url.pathname !== "/oauth/callback") {
          res.statusCode = 404;
          res.end("Not Found");
          return;
        }
        const returnedState = url.searchParams.get("state");
        const code = url.searchParams.get("code");
        const error = url.searchParams.get("error");
        if (error) {
          res.statusCode = 400;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(`<h3>授权失败：${error}</h3>`);
          finish(new Error(`Feishu OAuth error: ${error}`));
          return;
        }
        if (!code || returnedState !== state) {
          res.statusCode = 400;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end("<h3>无效的 OAuth 回调参数</h3>");
          return;
        }
        await userAuth.exchangeAuthorizationCode({ code, redirectUri, codeVerifier });
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<h3>✅ Antigravity 飞书用户身份授权成功！可以关闭此页面。</h3>");
        finish(null);
      } catch (err) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<h3>授权令牌交换失败，请查看终端日志。</h3>");
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const timer = setTimeout(() => finish(new Error("OAuth authorization timed out")), timeoutMs);
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.closeAllConnections();
      server.close(() => {
        if (err) reject(err);
        else resolve();
      });
    };

    server.listen(port, "127.0.0.1", () => {
      console.log(`[agent2feishu-oauth] Redirect URI: ${redirectUri}`);
      console.log(`[agent2feishu-oauth] Authorize URL: ${authUrl}`);
      if (options.openInBrowser !== false) {
        openBrowser(authUrl);
      }
    });
    server.on("error", (err) => finish(err));
  });
}

const entryPoint = process.argv[1];
const isDirectExecution =
  typeof entryPoint === "string" &&
  (entryPoint.endsWith("oauth.cjs") ||
    entryPoint.endsWith("antigravity-oauth.ts") ||
    (typeof import.meta?.url === "string" && pathToFileURL(entryPoint).href === import.meta.url));
if (isDirectExecution) {
  void runAntigravityUserOAuth().catch((error) => {
    console.error("[agent2feishu-oauth] Fatal error:", error);
    process.exitCode = 1;
  });
}
