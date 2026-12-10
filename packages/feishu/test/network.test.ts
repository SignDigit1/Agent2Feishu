import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { LookupFunction, AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FeishuHttpsAgent, createFeishuHttpInstance } from "../src/network.js";
import { Client, withTenantToken } from "@larksuiteoapi/node-sdk";

let root: string;
let key: Buffer;
let cert: Buffer;
const agents: FeishuHttpsAgent[] = [];
const servers: Server[] = [];
const addressLookup = (address: string): LookupFunction => (_hostname, options, callback) => {
  if (typeof options === "object" && options.all) callback(null, [{ address, family: 4 }]);
  else callback(null, address, 4);
};

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "feishu-network-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=open.feishu.cn",
    "-addext", "subjectAltName=DNS:open.feishu.cn", "-keyout", path.join(root, "key.pem"), "-out", path.join(root, "cert.pem")], { stdio: "ignore" });
  key = await readFile(path.join(root, "key.pem")); cert = await readFile(path.join(root, "cert.pem"));
});
afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer({ key, cert }, handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `https://open.feishu.cn:${(server.address() as AddressInfo).port}/messages` };
}
function agent(lookup: LookupFunction, alternate: (host: string) => Promise<string[]>, trust = true): FeishuHttpsAgent {
  const value = new FeishuHttpsAgent({ lookup, ...(trust ? { ca: cert } : {}) }, alternate);
  agents.push(value); return value;
}

describe("Feishu network connection failover", () => {
  it("carries the official SDK request through the fallback connection", async () => {
    let requests = 0;
    let authorization: string | undefined;
    const { url } = await listen(async (request, response) => {
      for await (const _chunk of request) { /* consume the SDK-generated request */ }
      requests++;
      authorization = request.headers.authorization;
      response.setHeader("content-type", "application/json"); response.end('{"code":0,"data":{"message_id":"fixture-message"}}');
    });
    const alternate = vi.fn(async () => ["127.0.0.1"]);
    const http = createFeishuHttpInstance(agent(addressLookup("127.0.0.2"), alternate));
    const client = new Client({ appId: "fixture-app", appSecret: "fixture-secret", disableTokenCache: true, httpInstance: http,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() } });
    const result = await client.request({ url, method: "POST", params: { receive_id_type: "chat_id" },
      data: { receive_id: "oc-fixture", msg_type: "text", content: JSON.stringify({ text: "fixture" }) } }, withTenantToken("fixture-token"));
    expect(result).toMatchObject({ code: 0, data: { message_id: "fixture-message" } });
    expect(requests).toBe(1); expect(authorization).toBe("Bearer fixture-token"); expect(alternate).toHaveBeenCalledOnce();
  });

  it("switches after TCP failure, preserves TLS hostname and sends a POST only once", async () => {
    const received: Array<{ body: string; host: string | undefined }> = [];
    const { server, url } = await listen(async (request, response) => {
      const body: Buffer[] = [];
      for await (const chunk of request) body.push(chunk);
      received.push({ body: Buffer.concat(body).toString(), host: request.headers.host });
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ code: 0 }));
    });
    let servername: string | undefined;
    server.on("secureConnection", socket => { servername = socket.servername; });
    const alternate = vi.fn(async () => ["127.0.0.1"]);
    const http = createFeishuHttpInstance(agent(addressLookup("127.0.0.2"), alternate));
    await expect(http.post(url, { text: "one message" })).resolves.toEqual({ code: 0 });
    expect(alternate).toHaveBeenCalledExactlyOnceWith("open.feishu.cn");
    expect(received).toEqual([{ body: JSON.stringify({ text: "one message" }), host: new URL(url).host }]);
    expect(servername).toBe("open.feishu.cn");
  });

  it("does not consult alternate DNS on a healthy connection", async () => {
    const { url } = await listen((_request, response) => { response.setHeader("content-type", "application/json"); response.end('{"code":0}'); });
    const alternate = vi.fn(async () => ["127.0.0.2"]);
    await expect(createFeishuHttpInstance(agent(addressLookup("127.0.0.1"), alternate)).get(url)).resolves.toEqual({ code: 0 });
    expect(alternate).not.toHaveBeenCalled();
  });

  it("does not transmit a cancelled request when alternate resolution finishes later", async () => {
    let received = 0;
    let release!: (addresses: string[]) => void;
    const { url } = await listen((_request, response) => { received++; response.end(); });
    const alternate = vi.fn(() => new Promise<string[]>(resolve => { release = resolve; }));
    const http = createFeishuHttpInstance(agent(addressLookup("127.0.0.2"), alternate));
    const controller = new AbortController();
    const options = { timeout: 10_000, signal: controller.signal };
    const result = http.post(url, { text: "cancelled" }, options).then(() => null, error => error);
    await vi.waitFor(() => expect(alternate).toHaveBeenCalledOnce(), { timeout: 2_500 });
    controller.abort();
    expect(await result).toMatchObject({ code: "ERR_CANCELED" });
    release(["127.0.0.1"]);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(received).toBe(0);
  });

  it("never retries when the server received the body but the response was lost", async () => {
    let received = 0;
    const { url } = await listen(async (request) => {
      for await (const _chunk of request) { /* consume the actual HTTP body */ }
      received++; request.socket.destroy();
    });
    const alternate = vi.fn(async () => ["127.0.0.1"]);
    await expect(createFeishuHttpInstance(agent(addressLookup("127.0.0.1"), alternate)).post(url, { text: "do not duplicate" })).rejects.toThrow();
    expect(received).toBe(1);
    expect(alternate).not.toHaveBeenCalled();
  });

  it("does not hide HTTP permission errors by switching nodes", async () => {
    let received = 0;
    const { url } = await listen((_request, response) => { received++; response.writeHead(403); response.end("forbidden"); });
    const alternate = vi.fn(async () => ["127.0.0.1"]);
    await expect(createFeishuHttpInstance(agent(addressLookup("127.0.0.1"), alternate)).post(url, {})).rejects.toMatchObject({ response: { status: 403 } });
    expect(received).toBe(1); expect(alternate).not.toHaveBeenCalled();
  });

  it("rejects an untrusted certificate without transmitting a message", async () => {
    let received = 0;
    const { url } = await listen((_request, response) => { received++; response.end(); });
    const alternate = vi.fn(async () => ["127.0.0.1"]);
    await expect(createFeishuHttpInstance(agent(addressLookup("127.0.0.1"), alternate, false)).post(url, {})).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    expect(received).toBe(0); expect(alternate).not.toHaveBeenCalled();
  });

  it("rejects a valid chain for a different hostname even on a fallback address", async () => {
    let received = 0;
    const { url } = await listen((_request, response) => { received++; response.end(); });
    const alternate = vi.fn(async () => ["127.0.0.1"]);
    const wrongHost = url.replace("open.feishu.cn", "other.feishu.cn");
    await expect(createFeishuHttpInstance(agent(addressLookup("127.0.0.2"), alternate)).post(wrongHost, {})).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    expect(received).toBe(0); expect(alternate).toHaveBeenCalledOnce();
  });

  it("tries a second freshly resolved address when the first is also unavailable", async () => {
    const { url } = await listen((_request, response) => { response.setHeader("content-type", "application/json"); response.end('{"code":0}'); });
    const alternate = vi.fn(async () => ["127.0.0.3", "127.0.0.1"]);
    await expect(createFeishuHttpInstance(agent(addressLookup("127.0.0.2"), alternate)).get(url)).resolves.toEqual({ code: 0 });
    expect(alternate).toHaveBeenCalledOnce();
  });

  it("retains the SDK streaming and return-headers response contracts", async () => {
    const { url } = await listen((_request, response) => { response.setHeader("x-test", "present"); response.end("file bytes"); });
    const http = createFeishuHttpInstance(agent(addressLookup("127.0.0.1"), async () => []));
    const result = await http.get<{ data: AsyncIterable<Buffer>; headers: Record<string, string> }>(url, { responseType: "stream", $return_headers: true });
    const chunks: Buffer[] = [];
    for await (const chunk of result.data) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("file bytes"); expect(result.headers["x-test"]).toBe("present");
  });
});
