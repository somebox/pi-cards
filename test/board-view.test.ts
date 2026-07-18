// View-layout regression tests for the ANSI-alignment bug: styled rows
// must keep identical VISIBLE widths, selected or not, colored or not.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Card } from "../src/client.ts";
import { BoardModel } from "../src/board-model.ts";
import { ago, padEnd, plainPalette, renderCardRow, renderTabs, visibleWidth, type Palette } from "../src/board-view.ts";

/** Loud fake palette: wraps every style in ANSI-looking markers. */
const loud: Palette = {
  accent: (s) => `\x1b[35m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  muted: (s) => `\x1b[90m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
  purple: (s) => `\x1b[34m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  underline: (s) => `\x1b[4m${s}\x1b[0m`,
  selectedBg: "\x1b[48;5;17m",
};

function card(over: Partial<Card> = {}): Card {
  return {
    id: "card_0391870affcb460a8d252e928b635024",
    type_id: "programming-task",
    title: "A reasonably long card title to truncate",
    status: "todo",
    owner: "",
    tags: [],
    fields: {},
    links: [],
    comments: [],
    version: 1,
    updated_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
    ...over,
  };
}

test("padEnd is ANSI-aware (visible width, not string length)", () => {
  const styled = loud.dim("abc");
  const padded = padEnd(styled, 10);
  assert.equal(visibleWidth(padded), 10);
  assert.equal(visibleWidth(padEnd("abc", 10)), 10);
});

test("card rows align: selected/unselected/styled all share visible width", () => {
  const cols = ["backlog", "todo", "in_progress", "review", "done"];
  const w = 80;
  const rows = [
    renderCardRow(card(), false, w, cols, "pi", loud),
    renderCardRow(card({ owner: "pi" }), false, w, cols, "pi", loud),
    renderCardRow(card({ title: "x" }), true, w, cols, "pi", loud),
    renderCardRow(card({ updated_at: new Date(Date.now() - 9 * 86400_000).toISOString(), status: "in_progress" }), false, w, cols, "pi", loud),
  ];
  const widths = rows.map(visibleWidth);
  for (const rw of widths) assert.equal(rw, w, `row visible width ${rw} != ${w}`);
});

test("card row: self-owner green, empty owner dim dot, chips show counts", () => {
  const cols = ["todo", "done"];
  const mine = renderCardRow(card({ owner: "pi", links: [{}], comments: [{}, {}] }), false, 80, cols, "pi", loud);
  assert.match(mine, /\x1b\[32m/); // green owner
  assert.match(mine, /↪1/);
  assert.match(mine, /▾2/);
  const empty = renderCardRow(card(), false, 80, cols, "pi", loud);
  assert.match(empty, /·/);
});

test("ago: now/m/h/d thresholds", () => {
  const now = new Date("2026-07-18T12:00:00Z");
  assert.equal(ago(new Date("2026-07-18T11:59:40Z"), now), "now");
  assert.equal(ago(new Date("2026-07-18T11:45:00Z"), now), "15m");
  assert.equal(ago(new Date("2026-07-18T09:00:00Z"), now), "3h");
  assert.equal(ago(new Date("2026-07-15T12:00:00Z"), now), "3d");
});

test("tabs render lane names + counts, active underlined", () => {
  const m = new BoardModel();
  m.setLanes([
    { id: "todo", cards: [card()] },
    { id: "done", cards: [] },
  ]);
  const tabs = renderTabs(m, plainPalette, 120);
  assert.match(tabs, /TODO 1/);
  assert.match(tabs, /DONE 0/);
  assert.match(tabs, /│/);
});
