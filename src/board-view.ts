// Pure view layout for the interactive board: model → string lines.
// No pi imports — fully unit-testable. Styling is applied by the caller
// (the component) via a small palette interface so tests stay ANSI-free.
import type { Card } from "./client.ts";
import { compactRow } from "./format.ts";
import { clamp, type BoardModel, type Lane } from "./board-model.ts";
import { shortId } from "./session.ts";

export interface Palette {
  accent(s: string): string;
  dim(s: string): string;
  muted(s: string): string;
  selected(s: string): string;
  warn(s: string): string;
}

export const plainPalette: Palette = {
  accent: (s) => s,
  dim: (s) => s,
  muted: (s) => s,
  selected: (s) => s,
  warn: (s) => s,
};

export const MAX_LANE_ROWS = 12;
export const MAX_DETAIL_ROWS = 20;

function truncate(s: string, w: number): string {
  if (w <= 0) return "";
  return s.length <= w ? s : `${s.slice(0, Math.max(0, w - 1))}…`;
}

function pad(s: string, w: number): string {
  const t = truncate(s, w);
  return t + " ".repeat(Math.max(0, w - t.length));
}

/** Header: board name, backend, filter indicator. */
export function renderHeader(model: BoardModel, boardName: string, backend: string, p: Palette): string[] {
  const filter = model.filter !== "" ? p.warn(`  /${model.filter}`) : "";
  return [p.accent(`▦ ${boardName}`) + p.dim(` · ${backend}`) + filter];
}

/**
 * Lanes side by side. Each lane: title + up to MAX_LANE_ROWS cards with a
 * selection window that keeps the selected card visible.
 */
export function renderLanes(model: BoardModel, lanes: Lane[], width: number, p: Palette): string[] {
  const n = Math.max(1, lanes.length);
  const gutter = 2;
  const laneW = Math.max(12, Math.floor((width - gutter * (n - 1)) / n));
  const windows = lanes.map((lane, li) => {
    const isActive = li === model.laneIdx && model.mode === "browse";
    const len = lane.cards.length;
    const start = isActive ? clamp(model.cardIdx - MAX_LANE_ROWS + 1, 0, Math.max(0, len - MAX_LANE_ROWS)) : 0;
    return { lane, isActive, start, rows: lane.cards.slice(start, start + MAX_LANE_ROWS) };
  });
  const height = Math.max(...windows.map((w) => w.rows.length), 0);
  const lines: string[] = [];
  // Lane titles.
  lines.push(
    windows
      .map(({ lane, isActive }) => {
        const title = `${lane.id.toUpperCase()} (${lane.cards.length})`;
        return pad(isActive ? p.accent(title) : p.muted(title), laneW);
      })
      .join(" ".repeat(gutter)),
  );
  // Card rows.
  for (let r = 0; r < height; r++) {
    lines.push(
      windows
        .map(({ lane, isActive, start, rows }) => {
          const card: Card | undefined = rows[r];
          if (!card) return " ".repeat(laneW);
          const idx = start + r;
          const selected = isActive && idx === model.cardIdx;
          const row = compactRow(card);
          return pad(selected ? p.selected(row) : row, laneW);
        })
        .join(" ".repeat(gutter)),
    );
  }
  if (lanes.every((l) => l.cards.length === 0)) {
    lines.push(p.dim("(no cards)"));
  }
  return lines;
}

/** Detail view: scrolled slice of pre-built lines, framed. */
export function renderDetail(model: BoardModel, width: number, p: Palette): string[] {
  const slice = model.detailLines.slice(model.detailScroll, model.detailScroll + MAX_DETAIL_ROWS);
  const more = model.detailScroll + MAX_DETAIL_ROWS < model.detailLines.length;
  const top = model.detailScroll > 0;
  const lines = [p.accent("card detail") + p.dim("  (j/k scroll · esc back)")];
  if (top) lines.push(p.dim("  ↑ more"));
  for (const line of slice) lines.push(truncate(line, width));
  if (more) lines.push(p.dim("  ↓ more"));
  return lines;
}

export function renderPicker(model: BoardModel, title: string, p: Palette): string[] {
  const lines = [p.accent(title), ""];
  model.pickOptions.forEach((opt, i) => {
    const marker = i === model.pickIdx ? p.accent("› ") : "  ";
    lines.push(`${marker}${i === model.pickIdx ? p.accent(opt) : opt}`);
  });
  lines.push("", p.dim("j/k move · enter confirm · esc cancel"));
  return lines;
}

export function renderInput(model: BoardModel, p: Palette): string {
  const label = model.inputPurpose === "filter" ? "filter" : "owner";
  return p.accent(`/${label}: `) + model.inputBuffer + p.dim("▌");
}

export function renderHelp(p: Palette): string[] {
  return [
    p.accent("cards board — keys"),
    "",
    "  h/l ←/→   lane            j/k ↑/↓   card / scroll",
    "  enter     open detail     esc       back / close",
    "  /         filter          r         refresh",
    "  s         move status (declared transitions only)",
    "  o         set owner       m         claim / release as self",
    "  c         comment         n         new card",
    "  e         edit description",
    "  w         work card (later card)    g  export (later card)",
    "  ?         this help       q         quit",
    "",
    p.dim("status moves offer only the board's declared transitions;"),
    p.dim("writes are version-checked with one automatic conflict retry."),
  ];
}

/** Footer: transient status message + mode-appropriate key hints. */
export function renderFooter(model: BoardModel, p: Palette): string[] {
  const lines: string[] = [];
  if (model.statusMsg) lines.push(p.warn(model.statusMsg));
  const hint =
    model.refreshHint === "manual"
      ? "press r to refresh (serverless — not live)"
      : model.refreshHint === "sse"
        ? "live via SSE"
        : "";
  lines.push(p.dim(["enter detail · / filter · s status · ? keys · q quit", hint].filter(Boolean).join("  ·  ")));
  return lines;
}

export { shortId };
