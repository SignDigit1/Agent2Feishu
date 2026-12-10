import { Resolver } from "node:dns/promises";
import { Agent, type AgentOptions, type RequestOptions } from "node:https";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, checkServerIdentity, type TLSSocket } from "node:tls";
import { defaultHttpInstance, type HttpInstance } from "@larksuiteoapi/node-sdk";

const CONNECT_TIMEOUT_MS = 1_500;

function isConnectionFailure(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code !== undefined && ["ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN"].includes(code);
}

async function resolveAlternate(hostname: string): Promise<string[]> {
  // This resolver is local to the bridge. It does not alter system DNS or
  // retain fixed Feishu endpoint IPs; it is consulted only after TCP failure.
  const resolver = new Resolver({ timeout: CONNECT_TIMEOUT_MS, tries: 1 });
  resolver.setServers(["223.5.5.5"]);
  return resolver.resolve4(hostname);
}

/** Establish the socket before giving it to HTTP. No application request can
 * be transmitted to a failed candidate or retried after a response is lost. */
export class FeishuHttpsAgent extends Agent {
  readonly #resolveAlternate: (hostname: string) => Promise<string[]>;
  readonly #pending = new Set<Socket>();
  #closed = false;

  constructor(options: AgentOptions = {}, resolve = resolveAlternate) {
    super({ keepAlive: true, maxSockets: 16, ...options, rejectUnauthorized: true });
    this.#resolveAlternate = resolve;
  }

  override createConnection(options: RequestOptions, callback?: Parameters<Agent["createConnection"]>[1]): ReturnType<Agent["createConnection"]> {
    const hostname = String(options.hostname ?? options.host ?? "");
    if (hostname !== "feishu.cn" && !hostname.endsWith(".feishu.cn")) return super.createConnection(options, callback);
    if (callback === undefined) throw new Error("Feishu connection requires asynchronous Agent callback");
    void this.#connect(options, hostname).then(
      socket => callback(null, socket),
      error => callback(error, undefined!),
    );
    return undefined;
  }

  override destroy(): void {
    this.#closed = true;
    for (const socket of this.#pending) socket.destroy(Object.assign(new Error("Feishu network agent closed"), { code: "ECANCELED" }));
    super.destroy();
  }

  async #connect(options: RequestOptions, hostname: string): Promise<TLSSocket> {
    let socket: Socket;
    try {
      socket = await this.#tcp(options, hostname);
    } catch (error) {
      if (!isConnectionFailure(error) || this.#closed) throw error;
      const addresses = [...new Set(await this.#resolveAlternate(hostname))];
      let lastError = error;
      let connected: Socket | undefined;
      // Bound recovery within the existing 10/15-second caller deadlines.
      // These are connection attempts, never retries of the HTTP operation.
      for (const address of addresses.slice(0, 2)) {
        try { connected = await this.#tcp(options, address); break; }
        catch (nextError) { lastError = nextError; if (!isConnectionFailure(nextError)) throw nextError; }
      }
      if (connected === undefined) throw lastError;
      socket = connected;
    }
    if (this.#closed) { socket.destroy(); throw Object.assign(new Error("Feishu network agent closed"), { code: "ECANCELED" }); }
    return new Promise<TLSSocket>((resolve, reject) => {
      const { host: _host, port: _port, path: _path, checkServerIdentity: _customIdentityCheck, ...tlsOptions } = options;
      let secure: TLSSocket;
      try { secure = connectTls({ ...tlsOptions, socket, servername: hostname, checkServerIdentity, rejectUnauthorized: true }); }
      catch (error) { socket.destroy(); reject(error); return; }
      this.#pending.add(secure);
      const timer = setTimeout(() => secure.destroy(Object.assign(new Error("Feishu TLS handshake timed out"), { code: "ETIMEDOUT" })), 3_000);
      timer.unref();
      const cleanup = () => { clearTimeout(timer); this.#pending.delete(secure); };
      secure.once("secureConnect", () => { cleanup(); resolve(secure); });
      // Certificate/handshake failure is not routed to another address.
      secure.once("error", error => { cleanup(); reject(error); });
    });
  }

  #tcp(options: RequestOptions, hostname: string): Promise<Socket> {
    if (this.#closed) return Promise.reject(Object.assign(new Error("Feishu network agent closed"), { code: "ECANCELED" }));
    return new Promise((resolve, reject) => {
      const socket = connectTcp({ host: hostname, port: Number(options.port ?? 443), lookup: options.lookup, localAddress: options.localAddress, autoSelectFamily: true });
      this.#pending.add(socket);
      const timer = setTimeout(() => socket.destroy(Object.assign(new Error("Feishu TCP connection timed out"), { code: "ETIMEDOUT" })), CONNECT_TIMEOUT_MS);
      timer.unref();
      const cleanup = () => { clearTimeout(timer); this.#pending.delete(socket); };
      socket.once("connect", () => { cleanup(); resolve(socket); });
      socket.once("error", error => { cleanup(); reject(error); });
    });
  }
}

export const feishuHttpsAgent = new FeishuHttpsAgent();
export function createFeishuHttpInstance(agent: Agent): HttpInstance {
  const http = defaultHttpInstance.create({ httpsAgent: agent, timeout: 15_000 });
  // Retain the official SDK's data/headers contract on an isolated instance.
  http.interceptors.response.use(response => {
    const config = response.config as typeof response.config & { $return_headers?: boolean };
    return config.$return_headers ? { data: response.data, headers: response.headers } : response.data;
  });
  // Axios types describe the pre-interceptor AxiosResponse. The SDK interface
  // describes the actual post-interceptor data returned above.
  return http as unknown as HttpInstance;
}
export const feishuHttpInstance = createFeishuHttpInstance(feishuHttpsAgent);
