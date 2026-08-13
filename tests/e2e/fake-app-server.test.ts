import { recoverInterruptedOperation } from "../../apps/bridge/src/diagnostics.js";
import { describe, expect, it } from "vitest";

class FakeAppServer {
  readonly starts: string[] = [];

  recover(input: { state: "pending" | "running" | "completed"; terminalEvent: "completed" | "failed" | null }): string {
    const result = recoverInterruptedOperation(input);
    if (result === "pending") this.starts.push("turn/start");
    return result;
  }
}

describe("fake App Server recovery", () => {
  it("does not replay a running turn whose remote result is unknown", () => {
    // Break caught: creating a second Codex turn after process death during turn/start.
    const server = new FakeAppServer();
    expect(server.recover({ state: "running", terminalEvent: null })).toBe("needs_confirmation");
    expect(server.starts).toEqual([]);
  });

  it("only starts work that was durably pending", () => {
    const server = new FakeAppServer();
    expect(server.recover({ state: "pending", terminalEvent: null })).toBe("pending");
    expect(server.starts).toEqual(["turn/start"]);
  });
});
