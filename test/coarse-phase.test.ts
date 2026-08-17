// P1.3: raw subagent progress → coarse board-published phases, monotonic.
import assert from "node:assert/strict";
import test from "node:test";

import { coarseRunPhase } from "../src/work.ts";

test("phases climb monotonically; thinking↔tool ping-pong never regresses", () => {
  let prev: string | null = null;
  const step = (phase: string, toolText?: string) => {
    const next = coarseRunPhase({ phase: phase as never, toolText }, prev);
    if (next) prev = next;
    return next;
  };
  assert.equal(step("thinking"), "planning");
  assert.equal(step("tool", "Read src/foo.ts"), "editing");
  assert.equal(step("thinking"), null, "no fall back to planning");
  assert.equal(step("tool", "bash go test ./..."), "testing");
  assert.equal(step("tool", "Edit src/foo.ts"), null, "editing after testing is not re-published");
  assert.equal(step("responding"), "summarizing");
  assert.equal(step("tool", "bash go test ./..."), null, "nothing outranks summarizing");
});

test("test-runner heuristics", () => {
  for (const line of ["go test ./...", "npm test", "npm run test", "pytest -q", "cargo test", "node --test", "vitest run", "jest --ci"]) {
    assert.equal(
      coarseRunPhase({ phase: "tool", toolText: `bash ${line}` }, "editing"),
      "testing",
      line,
    );
  }
  assert.equal(
    coarseRunPhase({ phase: "tool", toolText: "bash ls contest results" }, "editing"),
    null,
    "'contest' must not match the test heuristic",
  );
});
