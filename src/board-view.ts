// Pure view layout for the interactive board, mirroring the Go TUI's
// conventions (internal/tui/tui.go): lanes are TABS, the active lane is a
// full-width list, and rows use the constant gutter/type/id/title/owner/age/
// chips layout with ANSI-aware widths.
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Card } from "./client.ts";
import type { BoardModel, Lane } from "./board-model.ts";
import { clamp } from "./board-model.ts";
import { shortId } from "./session.ts";

export interface Palette {
  accent(s: string): string;
  dim(s: string): string;
  muted(s: string): string;
  green(s: string): string;
  warn(s: string): string;
  purple(s: string): string;
  bold(s: string): string;
  underline(s: string): string;
  /** Raw ANSI prefix for the selected-row background (getBgAnsi). */
  selectedBg: string;
}

/** ANSI-free palette for tests. */
export const plainPalette: Palette = {
  accent: (s) => s,
  dim: (s) => s,
  muted: (s) => s,
  green: (s) => s,
  warn: (s) => s,
  purple: (s) => s,
  bold: (s) => s,
  underline: (s) => s,
  selectedBg: "",
};

export const LIST_ROWS = 16;

/**
 * Truncate plain (no-ANSI) text to visible width, appending … when needed.
 *
 * Prefer this over pi-tui's truncateToWidth for fields we style afterward:
 * truncateToWidth injects `\x1b[0m` around the ellipsis, which resets Theme
 * colors/selection background when wrapped by palette helpers.
 */
export function truncPlain(s: string, w: number): string {
  if (w <= 0) return "";
  if (visibleWidth(s) <= w) return s;
  if (w === 1) return "…";
  let out = "";
  let width = 0;
  for (const ch of s) {
    const cw = visibleWidth(ch);
    if (width + cw > w - 1) break;
    out += ch;
    width += cw;
  }
  return out + "…";
}

/** Pad to visible width w (truncating with … when over). Safe for pre-styled text. */
export function padEnd(s: string, w: number): string {
  const v = visibleWidth(s);
  if (v > w) return truncPlain(stripAnsi(s), w);
  return s + " ".repeat(w - v);
}

function padStart(s: string, w: number): string {
  const v = visibleWidth(s);
  if (v > w) return truncPlain(stripAnsi(s), w);
  return " ".repeat(w - v) + s;
}

/** Best-effort ANSI strip for overflow paths (card fields are plain). */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Go TUI paintRow: selection background spans the full row width; the bg
 * prefix is re-applied between segments (each styled segment ends with a
 * reset that would otherwise kill the background). */
function paintRow(selected: boolean, w: number, p: Palette, ...segs: string[]): string {
  if (!selected) {
    const content = segs.join("");
    return content + " ".repeat(Math.max(0, w - visibleWidth(content)));
  }
  const bg = p.selectedBg;
  const content = bg + segs.join(bg) + bg;
  const pad = Math.max(0, w - visibleWidth(content));
  return content + " ".repeat(pad) + "\x1b[0m";
}

/** Go TUI ago(): compact age. */
export function ago(t: Date, now: Date = new Date()): string {
  const d = Math.max(0, now.getTime() - t.getTime());
  const mins = Math.floor(d / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Stale only stands out in active lanes — first/last columns are parking. */
function ageStyle(age: string, status: string, columns: string[], p: Palette): string {
  const first = columns[0];
  const last = columns[columns.length - 1];
  if (status === first || status === last) return p.dim(age);
  const days = age.endsWith("d") ? Number.parseInt(age, 10) : 0;
  if (days >= 3) return p.warn(age);
  return p.muted(age);
}

function cardAge(card: Card): string {
  const raw = card.updated_at;
  if (typeof raw !== "string" || raw === "") return "";
  const t = new Date(raw);
  if (Number.isNaN(t.getTime())) return "";
  return ago(t);
}

function chips(card: Card, p: Palette): string {
  const parts: string[] = [];
  const links = (card.links ?? []).length;
  const comments = (card.comments ?? []).length;
  if (links > 0) parts.push(`↪${links}`);
  if (comments > 0) parts.push(`▾${comments}`);
  return p.dim(parts.join(" "));
}

/** One card row, constant layout so id/owner/age columns align on every row. */
export function renderCardRow(
  card: Card,
  selected: boolean,
  width: number,
  columns: string[],
  selfActor: string,
  p: Palette,
): string {
  const gut = selected ? p.purple("▌") : " ";
  const typeS = p.dim(padEnd(truncPlain(card.type_id, 12), 12));
  const idS = p.muted(padEnd(shortId(card.id), 8));
  const owner = card.owner ?? "";
  let ownerS = padEnd(truncPlain(owner === "" ? "·" : owner, 8), 8);
  if (owner !== "" && owner === selfActor) ownerS = p.green(ownerS);
  else if (owner === "") ownerS = p.dim(ownerS);
  const age = cardAge(card);
  const ageS = age === "" ? " ".repeat(5) : padStart(ageStyle(age, card.status, columns, p), 5);
  const chipsS = chips(card, p);
  // gut(1) · type(12) · id(8) · title(W) · owner(8) · age(5) · chips
  const fixed = 1 + 1 + 12 + 1 + 8 + 1 + 1 + 8 + 1 + 5 + 1;
  const titleW = Math.max(6, width - fixed - visibleWidth(chipsS));
  const titlePlain = padEnd(truncPlain(card.title, titleW), titleW);
  const title = selected ? p.bold(p.accent(titlePlain)) : titlePlain;
  return paintRow(selected, width, p, gut, " ", typeS, " ", idS, " ", title, " ", ownerS, " ", ageS, " ", chipsS);
}

/** Tab bar: ` NAME n ` tabs, dim │ separators, active underlined+accent. */
export function renderTabs(model: BoardModel, p: Palette, width: number): string {
  const tabs = model.lanes.map((lane, i) => {
    const label = ` ${lane.id.toUpperCase()} ${lane.cards.length} `;
    // bold/underline outside fg — Theme.fg wraps with SGR that can swallow chalk attrs.
    return i === model.laneIdx ? p.underline(p.bold(p.accent(label))) : p.dim(label);
  });
  const joined = ` ${tabs.join(p.dim("│"))}`;
  // truncateToWidth is OK here: tabs are already fully styled; trailing reset is fine.
  return truncateToWidth(joined, width);
}

/** Position/hints line under the tab bar. */
export function renderLaneLine(model: BoardModel, lane: Lane, p: Palette): string {
  const n = lane.cards.length;
  const pos = n > 0 ? p.dim(`${Math.min(model.cardIdx + 1, n)}/${n}`) : p.dim("empty");
  const filter = model.filter !== "" ? p.warn(`  /${model.filter}`) : "";
  const card = model.selectedCard();
  const sel = card ? p.muted(`  #${shortId(card.id)}`) : "";
  return `${pos}${sel}${filter}`;
}

/** The active lane as a full-width list with a scrolling window. */
export function renderList(
  model: BoardModel,
  lane: Lane,
  columns: string[],
  selfActor: string,
  width: number,
  p: Palette,
): string[] {
  const scroll = clamp(model.cardIdx - LIST_ROWS + 1, 0, Math.max(0, lane.cards.length - LIST_ROWS));
  const rows = lane.cards.slice(scroll, scroll + LIST_ROWS);
  const lines = rows.map((c, r) =>
    renderCardRow(c, scroll + r === model.cardIdx, width, columns, selfActor, p),
  );
  if (lane.cards.length === 0) lines.push(p.dim("  (no cards)"));
  if (scroll > 0) lines.unshift(p.dim("  ↑ more"));
  if (scroll + LIST_ROWS < lane.cards.length) lines.push(p.dim("  ↓ more"));
  return lines;
}

export { visibleWidth };

// ---------- overlays (detail, picker, input, help, footer) ----------

export const MAX_DETAIL_ROWS = 20;

/** Detail view: scrolled slice of pre-built lines. Constant total height
 * (head + ↑/content/↓ + padding) so the footer stays pinned. */
export function renderDetail(model: BoardModel, width: number, p: Palette): string[] {
  const head =
    p.accent("card detail") +
    p.dim("  (j/k scroll · s status · c comment · e edit · esc back)");
  const total = model.detailLines.length;
  const top = model.detailScroll > 0;
  const budget = MAX_DETAIL_ROWS - 1 - (top ? 1 : 0); // head + optional ↑
  const slice = model.detailLines.slice(model.detailScroll, model.detailScroll + budget);
  const more = model.detailScroll + slice.length < total;
  const lines = [head];
  if (top) lines.push(p.dim("  ↑ more"));
  for (const line of slice) lines.push(truncateToWidth(line, width));
  if (more) lines.push(p.dim("  ↓ more"));
  while (lines.length < MAX_DETAIL_ROWS + 1) lines.push("");
  return lines;
}

export function renderPicker(model: BoardModel, title: string, p: Palette): string[] {
  const lines = [p.accent(title), ""];
  model.pickOptions.forEach((opt, i) => {
    const n = i < 9 ? p.dim(`${i + 1} `) : "  ";
    const marker = i === model.pickIdx ? p.purple("▌") : " ";
    const label = i === model.pickIdx ? p.accent(p.bold(opt)) : opt;
    lines.push(`${marker}${n}${label}`);
  });
  lines.push("", p.dim("1-9 / j/k · enter confirm · esc cancel"));
  return lines;
}

export function renderInput(model: BoardModel, p: Palette): string {
  const label = model.inputPurpose === "filter" ? "filter" : "owner (empty clears)";
  return p.accent(`${label}: `) + model.inputBuffer + p.dim("▌") + p.dim("  enter apply · esc cancel");
}

export function renderHelp(p: Palette): string[] {
  return [
    p.accent(p.bold("cards board — keys")),
    "",
    p.muted("navigate"),
    "  h/l ←/→   switch lane (tabs)     j/k ↑/↓   move / scroll detail",
    "  enter     open card detail       esc       back · clear filter · quit",
    "",
    p.muted("edit selected card"),
    "  s         move status (legal transitions only; 1-9 in picker)",
    "  c         add comment            e         edit description",
    "  o         set owner              m         claim / release as self",
    "  n         new card in this lane",
    "",
    p.muted("agent / sync"),
    "  w         work card (subagent)   g         export board to git",
    "",
    p.muted("other"),
    "  /         filter                 r         refresh",
    "  ?         this help              q         quit",
    "",
    p.dim("status moves offer only the board's declared transitions;"),
    p.dim("writes are version-checked with one automatic conflict retry."),
  ];
}

/** Footer: transient status message + mode-aware key hints. */
export function renderFooter(model: BoardModel, p: Palette): string[] {
  const lines: string[] = [];
  if (model.statusMsg) lines.push(p.warn(`▸ ${model.statusMsg}`));

  let keys: string;
  if (model.mode === "detail") {
    keys = "s status · c comment · e edit · m claim · esc back";
  } else if (model.mode === "pick-status") {
    keys = "1-9 / j/k · enter confirm · esc cancel";
  } else if (model.mode === "input") {
    keys = "enter apply · esc cancel";
  } else {
    keys = "enter · s status · c comment · e edit · m claim · ? help · esc quit";
  }

  const hint =
    model.refreshHint === "manual"
      ? "r refresh (not live)"
      : model.refreshHint === "sse"
        ? "live"
        : "";
  lines.push(p.dim([keys, hint].filter(Boolean).join("  ·  ")));
  return lines;
}
