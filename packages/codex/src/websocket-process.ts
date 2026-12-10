import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import WebSocket from "ws";
import type { JsonlProcess } from "./json-rpc-client.js";

/** Adapt one shared connection, not the server process, to the JSONL client. */
export async function connectLocalAppServer(socketPath: string, timeoutMs: number): Promise<JsonlProcess> {
  const socket = new WebSocket(`ws+unix://localhost${socketPath}:/rpc`, { handshakeTimeout: timeoutMs });
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => reject(error);
    socket.once("error", failed);
    socket.once("open", () => { socket.off("error", failed); resolve(); });
  });
  const transport = new EventEmitter() as EventEmitter & JsonlProcess;
  const stdout = new PassThrough();
  Object.assign(transport, {
    stdout,
    stdin: new Writable({ write(chunk, _encoding, done) { socket.send(String(chunk).trimEnd(), done); } }),
    // Stopping the bridge must never terminate the desktop's shared service.
    kill() { socket.close(); return true; },
  });
  socket.on("message", data => stdout.write(`${String(data)}\n`));
  socket.on("error", error => transport.emit("error", error));
  socket.on("close", () => stdout.end());
  return transport;
}
