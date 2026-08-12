import { describe, expect, it } from "vitest";

import { CodexAppServer } from "../src/app-server.js";
import { FakeJsonlProcess, makeThread } from "./fake-jsonl-process.js";

const initializeResult = {
  userAgent: "codex-test",
  codexHome: "/fake/codex-home",
  platformFamily: "unix",
  platformOs: "macos",
};

async function startFakeServer(): Promise<{ server: CodexAppServer; fake: FakeJsonlProcess }> {
  const fake = new FakeJsonlProcess();
  const starting = CodexAppServer.start({ spawnProcess: () => fake });
  const initialize = fake.sentMessages()[0];
  fake.emitLine({ id: initialize?.id, result: initializeResult });
  return { server: await starting, fake };
}

describe("CodexAppServer", () => {
  it("spawns stdio app-server and sends initialized only after initialize succeeds", async () => {
    const fake = new FakeJsonlProcess();
    const spawnCalls: unknown[][] = [];
    const starting = CodexAppServer.start({
      command: "codex-test",
      spawnProcess: (...args) => {
        spawnCalls.push(args);
        return fake;
      },
    });

    expect(spawnCalls).toEqual([
      ["codex-test", ["app-server"], { stdio: ["pipe", "pipe", "pipe"] }],
    ]);
    expect(fake.sentMessages()).toEqual([
      {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "codex-feishu-sync", title: "Codex Feishu Sync", version: "0.1.0" },
          capabilities: { experimentalApi: false, requestAttestation: false },
        },
      },
    ]);

    fake.emitLine({ id: 1, result: initializeResult });
    const server = await starting;

    expect(fake.sentMessages()[1]).toEqual({ method: "initialized" });
    server.stop();
  });

  it("maps stable thread and turn methods to their protocol names", async () => {
    const { server, fake } = await startFakeServer();
    const baseline = fake.sentMessages().length;

    const list = server.listThreads({ sourceKinds: ["vscode"], useStateDbOnly: true });
    let request = fake.sentMessages().at(-1);
    expect(request).toEqual({
      id: 2,
      method: "thread/list",
      params: { sourceKinds: ["vscode"], useStateDbOnly: true },
    });
    fake.emitLine({ id: request?.id, result: { data: [makeThread()], nextCursor: null, backwardsCursor: null } });
    await expect(list).resolves.toMatchObject({ data: [{ id: "thr-1" }] });

    const read = server.readThread("thr-1", false);
    request = fake.sentMessages().at(-1);
    expect(request).toEqual({
      id: 3,
      method: "thread/read",
      params: { threadId: "thr-1", includeTurns: false },
    });
    fake.emitLine({ id: request?.id, result: { thread: makeThread() } });
    await expect(read).resolves.toMatchObject({ thread: { id: "thr-1" } });

    const resume = server.resumeThread({ threadId: "thr-1", cwd: "/repo" });
    request = fake.sentMessages().at(-1);
    expect(request).toEqual({
      id: 4,
      method: "thread/resume",
      params: { threadId: "thr-1", cwd: "/repo" },
    });
    fake.emitLine({ id: request?.id, result: { thread: makeThread() } });
    await expect(resume).resolves.toMatchObject({ thread: { id: "thr-1" } });

    const turn = server.startTurn({
      threadId: "thr-1",
      clientUserMessageId: "feishu:message-1",
      input: [{ type: "text", text: "continue", text_elements: [] }],
    });
    request = fake.sentMessages().at(-1);
    expect(request).toEqual({
      id: 5,
      method: "turn/start",
      params: {
        threadId: "thr-1",
        clientUserMessageId: "feishu:message-1",
        input: [{ type: "text", text: "continue", text_elements: [] }],
      },
    });
    fake.emitLine({
      id: request?.id,
      result: {
        turn: {
          id: "turn-1",
          items: [],
          itemsView: "full",
          status: "inProgress",
          error: null,
          startedAt: 1_700_000_000,
          completedAt: null,
          durationMs: null,
        },
      },
    });
    await expect(turn).resolves.toMatchObject({ turn: { id: "turn-1" } });

    const interrupt = server.interruptTurn("thr-1", "turn-1");
    request = fake.sentMessages().at(-1);
    expect(request).toEqual({
      id: 6,
      method: "turn/interrupt",
      params: { threadId: "thr-1", turnId: "turn-1" },
    });
    fake.emitLine({ id: request?.id, result: {} });
    await expect(interrupt).resolves.toEqual({});

    expect(fake.sentMessages()).toHaveLength(baseline + 5);
    server.stop();
  });

  it("responds to approvals with the original server request ID", async () => {
    const { server, fake } = await startFakeServer();

    server.respondToApproval("approval-7", { decision: "acceptForSession" });

    expect(fake.sentMessages().at(-1)).toEqual({
      id: "approval-7",
      result: { decision: "acceptForSession" },
    });
    server.stop();
  });

  it("forwards only the stable notification and approval surface", async () => {
    const { server, fake } = await startFakeServer();
    const notifications: unknown[] = [];
    const unsubscribe = server.onNotification((notification) => notifications.push(notification));

    fake.emitLine({ method: "experimental/changed", params: { value: true } });
    fake.emitLine({
      method: "item/agentMessage/delta",
      params: { threadId: "thr-1", turnId: "turn-1", itemId: "item-1", delta: "hello" },
    });
    fake.emitLine({
      method: "turn/completed",
      params: {
        threadId: "thr-1",
        turn: {
          id: "turn-1",
          items: [],
          itemsView: "full",
          status: "completed",
          error: null,
          startedAt: 1_700_000_000,
          completedAt: 1_700_000_001,
          durationMs: 1_000,
        },
      },
    });
    fake.emitLine({ method: "thread/archived", params: { threadId: "thr-1" } });
    fake.emitLine({ method: "thread/unarchived", params: { threadId: "thr-1" } });
    fake.emitLine({
      method: "thread/name/updated",
      params: { threadId: "thr-1", threadName: "Renamed task" },
    });
    fake.emitLine({
      method: "serverRequest/resolved",
      params: { threadId: "thr-1", requestId: "approval-0" },
    });
    fake.emitLine({
      id: "approval-1",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thr-1",
        turnId: "turn-1",
        itemId: "item-1",
        startedAtMs: 1_700_000_000_000,
        approvalId: null,
        environmentId: null,
        reason: "needs permission",
        networkApprovalContext: null,
        command: "pnpm test",
        cwd: "/repo",
        commandActions: null,
        proposedExecpolicyAmendment: null,
        proposedNetworkPolicyAmendments: null,
      },
    });

    expect(
      notifications.map((notification) =>
        typeof notification === "object" && notification !== null && "method" in notification
          ? notification.method
          : null,
      ),
    ).toEqual([
      "item/agentMessage/delta",
      "turn/completed",
      "thread/archived",
      "thread/unarchived",
      "thread/name/updated",
      "serverRequest/resolved",
      "item/commandExecution/requestApproval",
    ]);
    expect(notifications.at(-1)).toEqual({
      id: "approval-1",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thr-1",
        turnId: "turn-1",
        itemId: "item-1",
        startedAtMs: 1_700_000_000_000,
        approvalId: null,
        environmentId: null,
        reason: "needs permission",
        networkApprovalContext: null,
        command: "pnpm test",
        cwd: "/repo",
        commandActions: null,
        proposedExecpolicyAmendment: null,
        proposedNetworkPolicyAmendments: null,
      },
    });

    unsubscribe();
    fake.emitLine({ method: "thread/archived", params: { threadId: "thr-1" } });
    expect(notifications).toHaveLength(7);
    server.stop();
  });

  it("stops the owned app-server process", async () => {
    const { server, fake } = await startFakeServer();

    server.stop();

    expect(fake.killed).toBe(true);
  });
});
