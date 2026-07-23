// Runner registry: start/progress/finish + controls + widget lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runners } from "../src/runner-registry.ts";

function reset(): void {
  for (const r of runners.list()) {
    runners.finish(r.id, { ok: true, summary: "reset" });
  }
}

test("registry tracks a run through progress and finish", () => {
  reset();
  let cancelled = false;
  const id = runners.start({
    cardId: "card_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    title: "Ship it",
    batchIndex: 1,
    batchTotal: 3,
    controllable: true,
    control: {
      cancel: () => {
        cancelled = true;
      },
      pause: () => {},
      resume: () => {},
      steer: async () => {},
    },
  });
  const snap0 = runners.snapshot(id);
  assert.ok(snap0);
  assert.equal(snap0!.shortId, "aaaaaaaa");
  assert.equal(snap0!.phase, "spawning");
  assert.equal(snap0!.batchIndex, 1);

  runners.applyProgress(id, {
    lines: 12,
    phase: "tool",
    toolName: "bash",
    toolCount: 2,
    turnCount: 1,
    event: {
      kind: "tool_start",
      seq: 1,
      at: Date.now(),
      toolName: "bash",
      text: "bash go test",
    },
  });
  const snap1 = runners.snapshot(id)!;
  assert.equal(snap1.phase, "tool");
  assert.equal(snap1.toolCount, 2);
  assert.equal(snap1.currentTool, "bash");
  assert.equal(snap1.canPause, false);
  assert.equal(runners.pause(id), false, "cannot claim to pause while a detached tool is active");
  assert.ok(snap1.activity.some((a) => /bash go test/.test(a)));

  runners.applyProgress(id, {
    lines: 13,
    phase: "thinking",
    event: {
      kind: "tool_end",
      seq: 2,
      at: Date.now(),
      toolName: "bash",
      isError: true,
      text: "bash",
    },
  });
  assert.equal(runners.snapshot(id)?.currentTool, undefined, "ended failing tool is no longer current");

  const lines = runners.renderWidgetLines();
  assert.ok(lines[0]?.includes("1 running"));
  assert.ok(lines.some((l) => l.includes("#aaaaaaaa")));

  assert.equal(runners.cancel(id), true);
  assert.equal(cancelled, true);

  runners.finish(id, { ok: true, summary: "shipped" });
  assert.equal(runners.snapshot(id)?.phase, "done");
  assert.equal(runners.active().length, 0);
});

test("formatText lists controls", () => {
  reset();
  runners.start({
    cardId: "card_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    title: "Other",
    controllable: true,
    control: { cancel: () => {}, steer: async () => {} },
  });
  const text = runners.formatText();
  assert.match(text, /#bbbbbbbb/);
  assert.match(text, /steer/);
  reset();
});

test("UI bridge keeps completed runs visible during the recent window", () => {
  reset();
  let widget: string[] | undefined;
  let status: string | undefined;
  runners.setUiBridge({
    setWidget: (_key, lines) => {
      widget = lines;
    },
    setStatus: (_key, text) => {
      status = text;
    },
  });
  runners.setIdleStatus("cards · idle");
  const id = runners.start({
    cardId: "card_cccccccccccccccccccccccccccccccc",
    title: "Recent",
    control: { cancel: () => {} },
  });
  runners.finish(id, { ok: true, summary: "done" });
  assert.ok(widget?.[0]?.includes("recent"));
  assert.equal(status, "cards · idle");
  runners.setUiBridge(undefined);
});
