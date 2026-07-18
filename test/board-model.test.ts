// BoardModel unit tests: navigation clamping, detail scroll, filter,
// status picker, visibleLanes filtering.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Card } from "../src/client.ts";
import { BoardModel, defaultMatch, visibleLanes } from "../src/board-model.ts";

function card(id: string, status = "todo", title = "t"): Card {
  return { id: `card_${id}${"0".repeat(32 - id.length)}`, type_id: "programming-task", title, status, fields: {}, version: 1 };
}

function model(): BoardModel {
  const m = new BoardModel();
  m.setLanes([
    { id: "todo", cards: [card("aaaaaaaa"), card("bbbbbbbb"), card("cccccccc")] },
    { id: "doing", cards: [card("dddddddd")] },
    { id: "done", cards: [] },
  ]);
  return m;
}

test("lane navigation clamps and keeps cardIdx in range", () => {
  const m = model();
  m.left();
  assert.equal(m.laneIdx, 0);
  m.right();
  assert.equal(m.laneIdx, 1);
  assert.equal(m.cardIdx, 0);
  m.right();
  assert.equal(m.laneIdx, 2);
  m.right();
  assert.equal(m.laneIdx, 2, "clamped at last lane");
});

test("card navigation clamps within lane", () => {
  const m = model();
  m.up();
  assert.equal(m.cardIdx, 0);
  m.down(); m.down(); m.down();
  assert.equal(m.cardIdx, 2, "clamped at last card");
  m.down();
  assert.equal(m.cardIdx, 2);
  assert.equal(m.selectedCard()?.id.slice(5, 13), "cccccccc");
});

test("setLanes re-clamps stale selection after reload", () => {
  const m = model();
  m.cardIdx = 2;
  m.setLanes([{ id: "todo", cards: [card("aaaaaaaa")] }]);
  assert.equal(m.cardIdx, 0);
});

test("filter input lifecycle and visibleLanes", () => {
  const m = model();
  m.lanes[0].cards[1].title = "special needle";
  m.startInput("filter");
  for (const ch of "needle") m.inputChar(ch);
  const applied = m.confirmInput();
  assert.equal(applied, "needle");
  assert.equal(m.filter, "needle");
  const lanes = visibleLanes(m, defaultMatch);
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].cards.length, 1);
  assert.equal(lanes[0].cards[0].title, "special needle");
  m.clearFilter();
  assert.equal(visibleLanes(m, defaultMatch).length, 3);
});

test("defaultMatch hits title, short id, owner, status, tags", () => {
  const c = { ...card("ab12cd34", "review", "Fix SSE resume"), owner: "pi", tags: ["bug"] };
  assert.ok(defaultMatch("sse", c));
  assert.ok(defaultMatch("ab12cd34", c));
  assert.ok(defaultMatch("rev", c));
  assert.ok(defaultMatch("bug", c));
  assert.ok(defaultMatch("pi", c));
  assert.ok(!defaultMatch("zzz", c));
});

test("detail scroll stops at the last full page (footer pinned)", () => {
  const m = model();
  m.openDetail(Array.from({ length: 30 }, (_, i) => `line ${i}`));
  assert.equal(m.mode, "detail");
  for (let i = 0; i < 40; i++) m.down();
  assert.equal(m.detailScroll, 10, "max scroll = lines(30) - pageSize(20)");
  for (let i = 0; i < 40; i++) m.up();
  assert.equal(m.detailScroll, 0);
});

test("status picker: empty options rejected, confirm returns pick", () => {
  const m = model();
  assert.equal(m.startPick([]), false);
  assert.equal(m.mode, "browse");
  assert.equal(m.startPick(["in_progress", "review"]), true);
  m.down();
  assert.equal(m.confirmPick(), "review");
  assert.equal(m.mode, "browse");
});

test("input backspace and escape-cancel", () => {
  const m = model();
  m.startInput("owner");
  for (const ch of "pi") m.inputChar(ch);
  m.inputBackspace();
  assert.equal(m.inputBuffer, "p");
  m.closeOverlay();
  assert.equal(m.mode, "browse");
  assert.equal(m.inputBuffer, "");
});
