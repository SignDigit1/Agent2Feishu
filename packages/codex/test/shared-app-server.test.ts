import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { CodexAppServer } from "../src/app-server.js";

it("uses real Unix WebSocket framing and closes only the client connection", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "feishu-ws-"));
  const socketPath = path.join(directory, "control.sock");
  const http = createServer(); const ws = new WebSocketServer({ server: http, path: "/rpc" });
  const methods: string[] = [];
  ws.on("connection", socket => socket.on("message", data => {
    const message = JSON.parse(String(data)); methods.push(message.method);
    if (message.id !== undefined) socket.send(JSON.stringify({ id: message.id, result: message.method === "turn/steer" ? { turnId: message.params.expectedTurnId } : {} }));
  }));
  await new Promise<void>(resolve => http.listen(socketPath, resolve));
  try {
    const first = await CodexAppServer.start({ socketPath, experimentalApi: true });
    expect(first.isSharedConnection).toBe(true);
    await expect(first.steerTurn({ threadId: "thr", expectedTurnId: "turn", input: [] })).resolves.toEqual({ turnId: "turn" });
    first.stop();
    // A second connection remains possible: stop did not kill the shared server.
    const second = await CodexAppServer.start({ socketPath }); second.stop();
    expect(methods).toContain("turn/steer");
  } finally {
    for (const client of ws.clients) client.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
