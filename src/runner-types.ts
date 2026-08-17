// Shared types for card-work runners (visible activity + /runners control).

export type RunnerPhase =
  | "claiming"
  | "spawning"
  | "thinking"
  | "tool"
  | "responding"
  | "closeout"
  | "paused"
  | "done"
  | "failed"
  | "cancelled";

export type RunnerEventKind =
  | "agent_start"
  | "turn_start"
  | "turn_end"
  | "message_start"
  | "message_update"
  | "message_end"
  | "tool_start"
  | "tool_update"
  | "tool_end"
  | "agent_end"
  | "agent_settled"
  | "text"
  | "raw";

/** One structured progress tick from a live subagent. */
export interface RunnerProgressEvent {
  kind: RunnerEventKind;
  /** Monotonic event count for this run. */
  seq: number;
  at: number;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  /** Truncated human-facing line (tool args summary, assistant text, …). */
  text?: string;
}

export interface RunnerSnapshot {
  id: string;
  cardId: string;
  title: string;
  shortId: string;
  /** Board-published run id (run-log convention) — correlates the local
   * handle with the card's work_log/comment trail. */
  runId?: string;
  batchIndex?: number;
  batchTotal?: number;
  phase: RunnerPhase;
  stage: string;
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  toolCount: number;
  turnCount: number;
  /** Current / last tool name. */
  currentTool?: string;
  /** Rolling activity lines (newest last), already truncated. */
  activity: string[];
  /** Last assistant excerpt. */
  lastText?: string;
  error?: string;
  summary?: string;
  pid?: number;
  canSteer: boolean;
  canPause: boolean;
  paused: boolean;
}

export interface SpawnProgress {
  lines: number;
  lastText?: string;
  event?: RunnerProgressEvent;
  phase?: RunnerPhase;
  toolName?: string;
  toolCount?: number;
  turnCount?: number;
  /** Recent activity lines for multi-line UI. */
  activity?: string[];
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m${rem.toString().padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${(m % 60).toString().padStart(2, "0")}m`;
}

export function truncActivity(s: string, max = 72): string {
  const one = s.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  return one.slice(0, max - 1) + "…";
}

export function summarizeToolArgs(toolName: string, args: unknown): string {
  if (args == null || typeof args !== "object") return toolName;
  const a = args as Record<string, unknown>;
  const pick =
    (typeof a.command === "string" && a.command) ||
    (typeof a.cmd === "string" && a.cmd) ||
    (typeof a.path === "string" && a.path) ||
    (typeof a.file_path === "string" && a.file_path) ||
    (typeof a.filePath === "string" && a.filePath) ||
    (typeof a.pattern === "string" && a.pattern) ||
    (typeof a.query === "string" && a.query) ||
    (typeof a.q === "string" && a.q) ||
    (typeof a.id === "string" && a.id) ||
    (typeof a.url === "string" && a.url) ||
    "";
  if (!pick) return toolName;
  return `${toolName} ${truncActivity(String(pick), 48)}`;
}
