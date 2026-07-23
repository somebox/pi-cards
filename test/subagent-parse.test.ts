// Pure parsing / progress accumulation for JSONL agent events.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyParsedEvent,
  createProgressState,
  isRpcUnavailableError,
  parseAgentJsonLine,
  spawnSubagent,
} from "../src/subagent.ts";
import { summarizeToolArgs, truncActivity } from "../src/runner-types.ts";

test("parseAgentJsonLine: assistant message_end text", () => {
  const line = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "all done" }],
    },
  });
  const p = parseAgentJsonLine(line);
  assert.equal(p?.kind, "message_end");
  assert.equal(p?.text, "all done");
  assert.equal(p?.phase, "responding");
});

test("parseAgentJsonLine: assistant message_end exposes model failure", () => {
  const p = parseAgentJsonLine(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "provider unavailable",
      },
    }),
  );
  assert.equal(p?.kind, "message_end");
  assert.equal(p?.isError, true);
  assert.equal(p?.stopReason, "error");
  assert.equal(p?.errorMessage, "provider unavailable");
});

test("parseAgentJsonLine: tool start/end", () => {
  const start = parseAgentJsonLine(
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "1",
      args: { command: "go test ./..." },
    }),
  );
  assert.equal(start?.kind, "tool_start");
  assert.equal(start?.phase, "tool");
  assert.match(start?.argsSummary ?? "", /bash go test/);
  const end = parseAgentJsonLine(
    JSON.stringify({
      type: "tool_execution_end",
      toolName: "bash",
      toolCallId: "1",
      isError: false,
    }),
  );
  assert.equal(end?.kind, "tool_end");
  assert.equal(end?.phase, "thinking");
});

test("parseAgentJsonLine: text_delta", () => {
  const p = parseAgentJsonLine(
    JSON.stringify({
      type: "message_update",
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "Hello" },
    }),
  );
  assert.equal(p?.kind, "message_update");
  assert.equal(p?.text, "Hello");
});

test("parseAgentJsonLine: message_update prefers delta over cumulative text", () => {
  const p = parseAgentJsonLine(
    JSON.stringify({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "Hello" }] },
      assistantMessageEvent: { type: "text_delta", delta: "o" },
    }),
  );
  assert.equal(p?.text, "o");

  const state = createProgressState();
  applyParsedEvent(state, { type: "message_update", kind: "message_update", text: "Hel" });
  applyParsedEvent(state, { type: "message_update", kind: "message_update", text: "lo" });
  assert.equal(state.lastText, "Hello");
});

test("parseAgentJsonLine: ignores response acks and junk", () => {
  assert.equal(parseAgentJsonLine('{"type":"response","success":true}')?.type, "response");
  assert.equal(parseAgentJsonLine("not-json"), null);
  assert.equal(parseAgentJsonLine(""), null);
});

test("isRpcUnavailableError only accepts mode capability errors", () => {
  assert.equal(isRpcUnavailableError("Unknown mode: rpc"), true);
  assert.equal(isRpcUnavailableError("invalid value rpc for --mode"), true);
  assert.equal(isRpcUnavailableError("authentication failed"), false);
  assert.equal(isRpcUnavailableError("pi exited 1"), false);
});

test("spawnSubagent does not launch when the parent signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await spawnSubagent({
    prompt: "must not run",
    cwd: "/path/that/does/not/exist",
    signal: controller.signal,
  });
  assert.equal(result.aborted, true);
  assert.match(result.error ?? "", /before spawn/);
});

test("applyParsedEvent: counts tools/turns and notifies on tool boundaries", () => {
  const state = createProgressState();
  const t1 = applyParsedEvent(state, {
    kind: "turn_start",
    phase: "thinking",
    type: "turn_start",
  });
  assert.equal(t1.notify, true);
  assert.equal(t1.state.turnCount, 1);

  const t2 = applyParsedEvent(state, {
    kind: "tool_start",
    phase: "tool",
    toolName: "read",
    argsSummary: "read src/a.ts",
    type: "tool_execution_start",
  });
  assert.equal(t2.notify, true);
  assert.equal(t2.state.toolCount, 1);
  assert.equal(t2.progress.toolName, "read");
});

test("summarizeToolArgs + truncActivity helpers", () => {
  assert.equal(summarizeToolArgs("bash", { command: "ls -la" }), "bash ls -la");
  assert.equal(truncActivity("a".repeat(100), 10).length, 10);
  assert.match(truncActivity("a".repeat(100), 10), /…$/);
});
