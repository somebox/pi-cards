// View-layout regression tests for the ANSI-alignment bug: styled rows
// must keep identical VISIBLE widths, selected or not, colored or not.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Card } from "../src/client.ts";
import { BoardModel } from "../src/board-model.ts";
import {
  ago,
  padEnd,
  plainPalette,
  renderCardRow,
  renderFooter,
  renderHelp,
  renderTabs,
  truncPlain,
  visibleWidth,
  type Palette,
} from "../src/board-view.ts";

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
  const mine = renderCardRow(card({ owner: "pi", links: [{}], comments: [{}, {}] }), false, 100, cols, "pi", loud);
  assert.match(mine, /\x1b\[32m/); // green owner
  assert.match(mine, /↪1/);
  assert.match(mine, /▾2/);
  assert.match(mine, /0391870a/); // short id column
  const empty = renderCardRow(card(), false, 100, cols, "pi", loud);
  assert.match(empty, /·/);
});

test("truncPlain: no ANSI reset injected (unlike pi-tui truncateToWidth)", () => {
  const t = truncPlain("programming-task", 12);
  assert.equal(t, "programming…");
  assert.ok(!t.includes("\x1b"), "plain truncate must not inject SGR resets");
  // Styling after truncate must keep a single continuous color span.
  const styled = loud.dim(t);
  assert.equal(styled.indexOf("\x1b[0m"), styled.lastIndexOf("\x1b[0m"), "only the palette closer should reset");
});

test("footer advertises status/comment/edit; help no longer says later card", () => {
  const m = new BoardModel();
  const foot = renderFooter(m, plainPalette).join("\n");
  assert.match(foot, /s status/);
  assert.match(foot, /c comment/);
  assert.match(foot, /e edit/);
  assert.match(foot, /esc quit/);
  const help = renderHelp(plainPalette).join("\n");
  assert.match(help, /add comment/);
  assert.match(help, /edit description/);
  assert.ok(!help.includes("later card"));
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

test("styled detail: sections present, lines wrap to width", async () => {
  const { cardDetailStyled } = await import("../src/board-detail.ts");
  const c = card({
    owner: "pi",
    fields: {
      description: "a long description sentence that should wrap cleanly across the available width without breaking mid-escape",
      branch: "feat/x",
      work_log: [{ author: "pi", commit_hash: "abc1234", notes: "did things", timestamp: "2026-07-18T10:00:00Z" }],
    },
    links: [{ type_id: "depends-on", target: "card_fc89916f87be4907b219d3a0426411ed" }],
    comments: [{ author: "foz", body: "looks good", created_at: "2026-07-18T11:00:00Z" }],
  });
  const lines = cardDetailStyled(c, 60, "pi", plainPalette);
  const text = lines.join("\n");
  assert.match(text, /#0391870a A reasonably long card title/);
  assert.match(text, /description/);
  assert.match(text, /branch:/);
  assert.match(text, /work_log \(1\)/);
  assert.match(text, /pi · abc1234/);
  assert.match(text, /links \(1\)/);
  assert.match(text, /depends-on → fc89916f/);
  assert.match(text, /comments \(1\)/);
  assert.match(text, /foz/);
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 62, `line too wide: ${JSON.stringify(line)}`);
  }
});

test("renderDetail pads to constant height (pinned footer)", async () => {
  const { MAX_DETAIL_ROWS, renderDetail } = await import("../src/board-view.ts");
  const m = new BoardModel();
  m.openDetail(["one", "two"]);
  const short = renderDetail(m, 60, plainPalette);
  assert.equal(short.length, MAX_DETAIL_ROWS + 1, "short content padded to page height");
  m.openDetail(Array.from({ length: 50 }, (_, i) => `line ${i}`));
  m.detailScroll = 5;
  const long = renderDetail(m, 60, plainPalette);
  assert.equal(long.length, MAX_DETAIL_ROWS + 1, "long content also exactly page height (+↓more inside)");
});
