// Board interaction model — pure logic for the interactive component
// (navigation clamping, detail scroll, filter input, status picker).
// Kept pi-free so it is fully unit-testable (test/board-model.test.ts).
import type { Card } from "./client.ts";
import { shortId } from "./session.ts";

export type BoardMode = "browse" | "detail" | "pick-status" | "input" | "help";

/** What the input line is currently capturing. */
export type InputPurpose = "filter" | "owner";

export interface Lane {
  id: string;
  cards: Card[];
}

export class BoardModel {
  lanes: Lane[] = [];
  laneIdx = 0;
  cardIdx = 0;
  mode: BoardMode = "browse";
  detailScroll = 0;
  detailLines: string[] = [];
  /** Visible page size for detail mode (set by the component). */
  detailPageSize = 20;
  statusMsg = "";
  /** live-refresh hint: "sse" (live), "manual" (press r), "" (none). */
  refreshHint: "sse" | "manual" | "" = "";

  inputPurpose: InputPurpose = "filter";
  inputBuffer = "";
  filter = "";

  pickOptions: string[] = [];
  pickIdx = 0;

  /** The lanes selection/rendering operate on: filtered view when set. */
  private visible(): Lane[] {
    return visibleLanes(this, defaultMatch);
  }

  /** The lane the selection currently addresses. */
  currentLane(): Lane | undefined {
    return this.visible()[Math.min(this.laneIdx, this.visible().length - 1)];
  }

  setLanes(lanes: Lane[]): void {
    this.lanes = lanes;
    this.laneIdx = clamp(this.laneIdx, 0, Math.max(0, lanes.length - 1));
    const lane = lanes[this.laneIdx];
    this.cardIdx = clamp(this.cardIdx, 0, Math.max(0, (lane?.cards.length ?? 1) - 1));
  }

  selectedCard(): Card | undefined {
    return this.currentLane()?.cards[this.cardIdx];
  }

  left(): void {
    if (this.laneIdx > 0) {
      this.laneIdx -= 1;
      this.cardIdx = clamp(this.cardIdx, 0, Math.max(0, (this.lanes[this.laneIdx]?.cards.length ?? 1) - 1));
    }
  }

  right(): void {
    if (this.laneIdx < this.lanes.length - 1) {
      this.laneIdx += 1;
      this.cardIdx = clamp(this.cardIdx, 0, Math.max(0, (this.lanes[this.laneIdx]?.cards.length ?? 1) - 1));
    }
  }

  up(): void {
    if (this.mode === "pick-status") {
      this.pickIdx = Math.max(0, this.pickIdx - 1);
      return;
    }
    if (this.mode === "detail") {
      this.detailScroll = Math.max(0, this.detailScroll - 1);
      return;
    }
    this.cardIdx = Math.max(0, this.cardIdx - 1);
  }

  down(): void {
    if (this.mode === "pick-status") {
      this.pickIdx = Math.min(Math.max(0, this.pickOptions.length - 1), this.pickIdx + 1);
      return;
    }
    if (this.mode === "detail") {
      // Stop at the last full page — the footer stays pinned (no overshoot).
      const max = Math.max(0, this.detailLines.length - this.detailPageSize);
      this.detailScroll = Math.min(max, this.detailScroll + 1);
      return;
    }
    const len = this.currentLane()?.cards.length ?? 0;
    this.cardIdx = Math.min(Math.max(0, len - 1), this.cardIdx + 1);
  }

  openDetail(lines: string[]): void {
    this.detailLines = lines;
    this.detailScroll = 0;
    this.mode = "detail";
  }

  closeOverlay(): void {
    this.mode = "browse";
    this.inputBuffer = "";
    this.pickOptions = [];
  }

  startInput(purpose: InputPurpose): void {
    this.inputPurpose = purpose;
    this.inputBuffer = purpose === "filter" ? this.filter : "";
    this.mode = "input";
  }

  inputChar(ch: string): void {
    this.inputBuffer += ch;
  }

  inputBackspace(): void {
    this.inputBuffer = this.inputBuffer.slice(0, -1);
  }

  confirmInput(): string {
    const value = this.inputBuffer;
    if (this.inputPurpose === "filter") {
      this.filter = value;
      // Selection restarts at the top of the filtered view.
      this.laneIdx = 0;
      this.cardIdx = 0;
    }
    this.mode = "browse";
    this.inputBuffer = "";
    return value;
  }

  clearFilter(): void {
    this.filter = "";
    this.cardIdx = 0;
  }

  startPick(options: string[]): boolean {
    if (options.length === 0) return false;
    this.pickOptions = options;
    this.pickIdx = 0;
    this.mode = "pick-status";
    return true;
  }

  confirmPick(): string | undefined {
    const value = this.pickOptions[this.pickIdx];
    this.mode = "browse";
    this.pickOptions = [];
    return value;
  }

  say(msg: string): void {
    this.statusMsg = msg;
  }
}

/** Filtered view: when filter is set, one synthetic lane of matches. */
export function visibleLanes(model: BoardModel, matches: (q: string, c: Card) => boolean): Lane[] {
  if (model.filter === "") return model.lanes;
  const q = model.filter.toLowerCase();
  return [
    {
      id: `filter:${model.filter}`,
      cards: model.lanes.flatMap((l) => l.cards).filter((c) => matches(q, c)),
    },
  ];
}

/** Default matcher: title, short id, owner, tags, status. */
export function defaultMatch(q: string, c: Card): boolean {
  return (
    c.title.toLowerCase().includes(q) ||
    shortId(c.id).startsWith(q) ||
    (c.owner ?? "").toLowerCase().includes(q) ||
    (c.tags ?? []).some((t) => t.toLowerCase().includes(q)) ||
    c.status.toLowerCase().includes(q)
  );
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
