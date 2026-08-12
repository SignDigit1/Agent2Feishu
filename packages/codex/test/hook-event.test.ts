import { describe, expect, it } from "vitest";

import { normalizeHookInput, renderHookResponse } from "../src/hook-event.js";

describe("normalizeHookInput", () => {
  it("normalizes Codex snake_case hook fields into a HookEnvelope", () => {
    const event = normalizeHookInput({
      session_id: "thr-1",
      turn_id: "turn-1",
      cwd: "/repo",
      hook_event_name: "Stop",
      model: "gpt-5",
      prompt: "fix it",
      stop_hook_active: false,
      last_assistant_message: "done",
      tool_response: "must not be copied",
    });

    expect(event).toEqual({
      sessionId: "thr-1",
      turnId: "turn-1",
      event: "Stop",
      cwd: "/repo",
      model: "gpt-5",
      prompt: "fix it",
      toolName: null,
      lastAssistantMessage: "done",
      stopHookActive: false,
      hookId: null,
      hookTimestamp: null,
    });
  });

  it("uses null and false defaults for fields omitted by individual hook types", () => {
    expect(
      normalizeHookInput({
        session_id: "thr-1",
        cwd: "/repo",
        hook_event_name: "SessionStart",
      }),
    ).toEqual({
      sessionId: "thr-1",
      turnId: null,
      event: "SessionStart",
      cwd: "/repo",
      model: null,
      prompt: null,
      toolName: null,
      lastAssistantMessage: null,
      stopHookActive: false,
      hookId: null,
      hookTimestamp: null,
    });
  });

  it("preserves a stable hook event identity for null-turn delivery deduplication", () => {
    expect(
      normalizeHookInput({
        session_id: "thr-1",
        cwd: "/repo",
        hook_event_name: "Stop",
        event_id: "evt-9",
        timestamp: 1_723_456_789,
      }),
    ).toEqual(expect.objectContaining({ turnId: null, hookId: "evt-9", hookTimestamp: 1_723_456_789 }));
  });

  it("rejects unsupported hook event names", () => {
    expect(() =>
      normalizeHookInput({
        session_id: "thr-1",
        cwd: "/repo",
        hook_event_name: "BeforeToolUse",
      }),
    ).toThrow();
  });
});

describe("renderHookResponse", () => {
  it("renders a valid blocking Stop continuation", () => {
    expect(renderHookResponse("next requirement")).toEqual({
      decision: "block",
      reason: "next requirement",
    });
  });

  it("renders an empty object when no continuation is available", () => {
    expect(renderHookResponse(null)).toEqual({});
    expect(renderHookResponse("")).toEqual({});
  });
});
