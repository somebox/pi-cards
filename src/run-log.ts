// Run-log convention (P1): how pi-cards publishes run progress onto the card
// so any client of the cards HTTP/SSE contract (web UI, CLI, the standalone
// inspector) can observe runs live and historically. No cards-core changes:
//
// - Card types that declare a `work_log` repeating field get progress as
//   appended entries. Cards validates entries STRICTLY against item_fields
//   (unknown keys are rejected — internal/core/validate.go validateEntry), so
//   the structured payload rides in the `notes` field as a marker line.
// - Every run ends with a comment whose FIRST line is the same marker; types
//   without work_log also get their `start` as a comment.
// - The marker grammar is one line, machine-parseable, human-tolerable:
//     [pi-run <run_id> <event>] <free text…>
//   where <event> is `start`, `phase=<name>`, `done`, or `failed`.
//
// Consumers fold these (plus owner/status transitions) into run timelines;
// see docs/run-log.md and the fixtures in test/fixtures/run-log/.
import { randomBytes } from "node:crypto";

export type RunTerminalEvent = "done" | "failed";
export type RunEventKind = "start" | "phase" | RunTerminalEvent;

export interface RunMarker {
  runId: string;
  event: RunEventKind;
  /** Coarse phase name; only present when event === "phase". */
  phase?: string;
  /** Free text after the marker (same line). */
  detail?: string;
}

/** Coarse phases a run may report — deliberately small; not per-tool. */
export const RUN_PHASES = ["planning", "editing", "testing", "summarizing"] as const;

const RUN_ID_RE = /^pr_[0-9a-z]+_[0-9a-f]{8}$/;
const MARKER_RE = /^\[pi-run (pr_[0-9a-z]+_[0-9a-f]{8}) (start|done|failed|phase=([a-z][a-z0-9-]*))\](?: (.*))?$/;

/** Sortable-ish, collision-safe across sessions, boring. */
export function mintRunId(now = Date.now()): string {
  return `pr_${now.toString(36)}_${randomBytes(4).toString("hex")}`;
}

export function isRunId(s: string): boolean {
  return RUN_ID_RE.test(s);
}

/** Render the one-line marker. Detail is flattened to a single line. */
export function formatRunMarker(m: RunMarker): string {
  const event = m.event === "phase" ? `phase=${m.phase ?? "unknown"}` : m.event;
  const detail = m.detail ? ` ${m.detail.replace(/\s+/g, " ").trim()}` : "";
  return `[pi-run ${m.runId} ${event}]${detail}`;
}

/** Parse a marker from the FIRST line of a notes/comment body; null if absent. */
export function parseRunMarker(text: string): RunMarker | null {
  const firstLine = text.split("\n", 1)[0] ?? "";
  const match = MARKER_RE.exec(firstLine.trim());
  if (!match) return null;
  const [, runId, rawEvent, phase, detail] = match;
  const out: RunMarker = rawEvent!.startsWith("phase=")
    ? { runId: runId!, event: "phase", phase: phase! }
    : { runId: runId!, event: rawEvent as RunEventKind };
  if (detail) out.detail = detail;
  return out;
}

/**
 * A work_log entry that fits the demo `work_log` item_fields contract
 * (author + commit_hash + timestamp required, notes free text). The marker
 * always leads `notes`.
 */
export interface WorkLogEntryInput {
  marker: RunMarker;
  actor: string;
  /** Best-known commit at emit time (claim head is fine for phase ticks). */
  commitHash: string;
  at?: Date;
}

export function buildWorkLogEntry(input: WorkLogEntryInput): Record<string, unknown> {
  return {
    author: input.actor,
    commit_hash: input.commitHash || "unknown",
    timestamp: (input.at ?? new Date()).toISOString(),
    notes: formatRunMarker(input.marker),
  };
}

/** Terminal comment: marker first line, then human prose (required for
 * cards UI/CLI plain-text rendering — prose is the primary reading surface). */
export function buildRunComment(marker: RunMarker, body?: string): string {
  const head = formatRunMarker(marker);
  const rest = body?.trim();
  return rest ? `${head}\n\n${rest}` : head;
}
