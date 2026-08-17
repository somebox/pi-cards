// P0.4: terminal runs stay inspectable for the whole session, bounded by
// count (oldest dropped beyond the cap) — never by a wall-clock prune.
import assert from "node:assert/strict";
import test from "node:test";

import { runners } from "../src/runner-registry.ts";

test("terminal runs survive finish() and are bounded to the newest 50", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 55; i++) {
    const id = runners.start({
      cardId: `card_${String(i).padStart(32, "0")}`,
      title: `run ${i}`,
      control: { cancel: () => {} },
    });
    ids.push(id);
    runners.finish(id, { ok: true, summary: `s${i}` });
    // Distinct updatedAt ordering for the oldest-first prune.
    await new Promise((r) => setTimeout(r, 2));
  }

  const listed = runners.list();
  const terminal = listed.filter((r) => r.phase === "done");
  assert.equal(terminal.length, 50, "cap at 50 terminal runs");

  // The oldest 5 were dropped; the newest 50 remain.
  for (const dropped of ids.slice(0, 5)) {
    assert.equal(runners.snapshot(dropped), undefined, `oldest run ${dropped} pruned`);
  }
  for (const kept of ids.slice(5)) {
    assert.ok(runners.snapshot(kept), `recent run ${kept} retained`);
  }

  // No wall-clock deletion pending: runs are still there after the old 60s
  // window would have applied (we obviously don't wait 60s — the guarantee is
  // structural: finish() schedules no timers anymore).
  assert.ok(runners.snapshot(ids[ids.length - 1]!));
});

test("finish() re-emits after pruning oldest terminal runs", () => {
  // Cap is 50; drive one past the edge and assert the listener saw the pruned count.
  const terminalCounts: number[] = [];
  const unsub = runners.onChange(() => {
    terminalCounts.push(
      runners.list().filter((r) => r.phase === "done" || r.phase === "failed" || r.phase === "cancelled")
        .length,
    );
  });
  try {
    const seed = runners.list().filter((r) => r.phase === "done").length;
    const toAdd = 50 - seed + 1; // one past the cap
    for (let i = 0; i < toAdd; i++) {
      const id = runners.start({
        cardId: `card_${String(i).padStart(32, "b")}`,
        title: `prune-emit ${i}`,
        control: { cancel: () => {} },
      });
      runners.finish(id, { ok: true });
    }
    assert.ok(terminalCounts.length > 0);
    assert.equal(terminalCounts[terminalCounts.length - 1], 50);
  } finally {
    unsub();
  }
});
