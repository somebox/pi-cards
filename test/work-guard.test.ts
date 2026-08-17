// P0.1: single-flight guard for work execution (command/tool/board share it).
import assert from "node:assert/strict";
import test from "node:test";

import { activeWork, beginWork, endWork } from "../src/work-register.ts";

test("beginWork claims the slot; a second begin is refused until endWork", () => {
  endWork(); // isolate from any prior test state
  assert.equal(activeWork(), null);

  assert.equal(beginWork("batch", "batch (todo, limit 3)"), true);
  const cur = activeWork();
  assert.ok(cur);
  assert.equal(cur.kind, "batch");
  assert.equal(cur.label, "batch (todo, limit 3)");
  assert.ok(cur.startedAt <= Date.now());

  // Second begin of any kind is refused and does not clobber the active label.
  assert.equal(beginWork("single", "work 12345678"), false);
  assert.equal(activeWork()?.label, "batch (todo, limit 3)");

  endWork();
  assert.equal(activeWork(), null);
  assert.equal(beginWork("single", "work 12345678"), true);
  endWork();
});

test("endWork is idempotent", () => {
  endWork();
  endWork();
  assert.equal(activeWork(), null);
});
