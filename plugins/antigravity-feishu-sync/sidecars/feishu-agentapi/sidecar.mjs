import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_LINE_BYTES = 1024 * 1024;
const SEND_TIMEOUT_MS = 15_000;

function runtimeRunDir() {
  return (
    process.env.ANTIGRAVITY_FEISHU_RUN_DIR ||
    path.join(homedir(), "Library", "Application Support", "Antigravity Feishu Sync", "run")
  );
}

function syncLsEndpointFile(runDir) {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) return false;
  const endpointPath = path.join(runDir, "ls-endpoint.json");
  writeFileSync(
    endpointPath,
    `${JSON.stringify({ lsAddress, csrfToken, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return true;
}

async function handleRequest(rawLine) {
  let req;
  try {
    req = JSON.parse(rawLine);
  } catch {
    return { ok: false, error: "invalid_json" };
  }

  if (!req || typeof req !== "object") {
    return { ok: false, error: "invalid_request" };
  }

  if (req.type === "ping") {
    return {
      ok: true,
      pid: process.pid,
      hasLsEnv: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
    };
  }

  if (req.type === "send-message") {
    const conversationId = typeof req.conversationId === "string" ? req.conversationId.trim() : "";
    const prompt = typeof req.prompt === "string" ? req.prompt : "";
    if (!conversationId || !prompt.trim()) {
      return { ok: false, error: "conversationId and prompt are required" };
    }
    try {
      const { stdout, stderr } = await execFileAsync(
        "agentapi",
        ["send-message", "--as-user", conversationId, prompt],
        { timeout: SEND_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      );
      return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
    } catch (error) {
      const err = error;
      const details = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join(" | ");
      return { ok: false, error: details || "agentapi send-message failed" };
    }
  }

  return { ok: false, error: `unsupported_type:${String(req.type ?? "")}` };
}

const runDir = runtimeRunDir();
mkdirSync(runDir, { recursive: true, mode: 0o700 });
const syncedEnv = syncLsEndpointFile(runDir);
const socketPath = path.join(runDir, "sidecar.sock");
try {
  rmSync(socketPath, { force: true });
} catch {
  // Ignore missing socket file.
}

const server = net.createServer((socket) => {
  let buffer = "";
  let closed = false;

  socket.on("data", (chunk) => {
    if (closed) return;
    buffer += chunk.toString("utf8");
    if (Buffer.byteLength(buffer, "utf8") > MAX_LINE_BYTES) {
      closed = true;
      socket.end(`${JSON.stringify({ ok: false, error: "payload_too_large" })}\n`);
      return;
    }
    const newlineIndex = buffer.indexOf("\n");
    if (newlineIndex === -1) return;
    const line = buffer.slice(0, newlineIndex);
    closed = true;
    void handleRequest(line)
      .then((res) => socket.end(`${JSON.stringify(res)}\n`))
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        socket.end(`${JSON.stringify({ ok: false, error: message })}\n`);
      });
  });

  socket.on("error", () => undefined);
});

server.listen(socketPath, () => {
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    // Ignore chmod error on non-POSIX filesystems.
  }
  console.log(
    `[antigravity-feishu-sidecar] listening on ${socketPath} (pid=${process.pid}, lsEnvSynced=${syncedEnv})`,
  );
});

function shutdown() {
  server.close(() => {
    try {
      rmSync(socketPath, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
