// cards_work tool + shared runners for the /cards work command and the
// board UI `w` key. work.ts stays pi-free; this file adapts it to pi.
import {
  DEFAULT_MAX_BYTES,
  truncateHead,
  type ExtensionAPI,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { CardsConfig } from "./config.ts";
import { loadConfig } from "./config.ts";
import { formatError } from "./format.ts";
import { runners } from "./runner-registry.ts";
import { requireClient, type SessionState } from "./session.ts";
import {
  boardIntrospection,
  runBatch,
  runCard,
  workDeps,
  type RunResult,
} from "./work.ts";

/** Attach footer status + multi-line widget to the runner registry (TUI). */
export function bindWorkUi(ctx: {
  hasUI?: boolean;
  ui?: {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (key: string, lines: string[] | undefined) => void;
    notify?: (msg: string, level?: "info" | "warning" | "error") => void;
  };
}): void {
  if (!ctx.hasUI || !ctx.ui) return;
  runners.setUiBridge({
    setStatus: (key, text) => ctx.ui?.setStatus?.(key, text),
    setWidget: (key, lines) => ctx.ui?.setWidget?.(key, lines),
    notify: (msg, level) => ctx.ui?.notify?.(msg, level),
  });
  runners.setIdleStatus(idleStatusPlaceholder);
}

// Overwritten once a session is known; keeps bridge restorations sensible.
let idleStatusPlaceholder = "cards";

/**
 * Single-flight guard for work execution. The /cards work slash command runs
 * its batch as a background promise (so pi's input loop stays free — see
 * P0.1); this guard keeps a second invocation (command, tool, or board) from
 * starting a parallel batch that would race the same actor's claims.
 */
export interface ActiveWork {
  kind: "single" | "batch";
  label: string;
  startedAt: number;
}

let active: ActiveWork | null = null;

export function activeWork(): ActiveWork | null {
  return active;
}

/** Returns false (and leaves state untouched) when work is already running. */
export function beginWork(kind: ActiveWork["kind"], label: string): boolean {
  if (active) return false;
  active = { kind, label, startedAt: Date.now() };
  return true;
}

export function endWork(): void {
  active = null;
}

/** Run one card by id with the real subagent spawner. */
export async function runWorkById(
  session: SessionState,
  cfg: CardsConfig,
  cwd: string,
  id: string,
  opts: { force?: boolean; keep?: boolean; signal?: AbortSignal },
  notify?: (msg: string) => void,
): Promise<RunResult> {
  const client = requireClient(session);
  notify?.(`introspecting board for work…`);
  const introspection = await boardIntrospection(client, session, cfg);
  const deps = workDeps(session, client, cfg, cwd, introspection, notify);
  return runCard(deps, id, opts);
}

/** Drain the todo lane (batch). */
export async function runWorkBatch(
  session: SessionState,
  cfg: CardsConfig,
  cwd: string,
  opts: { status?: string; type_id?: string; limit: number },
  notify?: (msg: string) => void,
): Promise<{ ran: RunResult[]; stoppedReason: string }> {
  const client = requireClient(session);
  notify?.(`introspecting board for batch work…`);
  const introspection = await boardIntrospection(client, session, cfg);
  if ((introspection.columns ?? []).length === 0) {
    const board = session.board ?? cfg.board ?? "(unset)";
    return {
      ran: [],
      stoppedReason: `no columns found for board "${board}" — check /cards board and workspace definitions`,
    };
  }
  const deps = workDeps(session, client, cfg, cwd, introspection, notify);
  return runBatch(deps, opts);
}

/** Idle footer status for the cards extension. */
export function idleStatus(session: SessionState): string {
  const text =
    session.mode === "http"
      ? `cards · ${session.url}`
      : session.mode === "cli"
        ? `cards · cli · ${session.workspaceDir}`
        : "cards · not connected";
  idleStatusPlaceholder = text;
  runners.setIdleStatus(text);
  return text;
}

/** Human-readable one-liner for a finished run. */
export function runResultLine(r: RunResult): string {
  const id = r.cardId.startsWith("card_") ? r.cardId.slice(5, 13) : r.cardId.slice(0, 8);
  const title = r.title ? ` "${r.title}"` : "";
  const bits = [
    r.ok ? "✓" : "✗",
    `${id}${title}`,
    r.stage !== "done" && !r.ok ? `@${r.stage}` : "",
    r.transition ? `→ ${r.transition}` : "",
    r.workLogAppended ? "worklog" : "",
    r.commentPosted ? "comment" : "",
    r.released ? "released" : "",
    r.error ? `(${r.error})` : "",
  ].filter(Boolean);
  return bits.join(" ");
}

/** Multi-line batch summary with stop reason always last. */
export function formatBatchSummary(ran: RunResult[], stoppedReason: string): string {
  const lines = ran.map(runResultLine);
  if (stoppedReason) lines.push(stoppedReason);
  if (lines.length === 0) return "(nothing ran)";
  const ok = ran.filter((r) => r.ok).length;
  const fail = ran.length - ok;
  if (ran.length > 0) {
    lines.unshift(`batch: ${ok} ok, ${fail} failed, ${ran.length} total`);
  }
  return lines.join("\n");
}

export function registerWorkTool(pi: ExtensionAPI, session: SessionState): void {
  pi.registerTool({
    name: "cards_work",
    label: "Cards Work",
    description:
      "Execute a card with a subagent: preflight (refuses cards owned by others or terminal), claim as the resolved actor, run a pi subagent on the assembled prompt, then close out with a work_log entry, a summary comment (with git diff stat), and a transition to review. Failure leaves status, comments the error, and releases the claim unless keep=true.",
    promptSnippet: "Execute a card end-to-end with a subagent (claim → work → close-out)",
    promptGuidelines: [
      "Use cards_work when the user asks to work/execute/do a card; use cards_take_next + cards_work for 'work the todo lane'.",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Full or leading-8 short id" }),
      force: Type.Optional(Type.Boolean({ description: "Run despite ownership/terminal status" })),
      keep: Type.Optional(Type.Boolean({ description: "Keep the claim on failure" })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const cfg = loadConfig(ctx.cwd);
      if (!beginWork("single", params.id)) {
        const cur = activeWork();
        throw new Error(
          `cards_work: work is already running (${cur?.label ?? "?"}) — wait for it to finish or watch /runners`,
        );
      }
      bindWorkUi(ctx);
      idleStatus(session);
      const notify = (msg: string) => {
        onUpdate?.({ content: [{ type: "text", text: msg }], details: {} });
        // Registry drives multi-line widget + richer footer while a run is live;
        // keep single-line status as a fallback for pre-spawn stages.
        if (ctx.hasUI && runners.active().length === 0) ctx.ui.setStatus("cards", msg);
      };
      try {
        const r = await runWorkById(
          session,
          cfg,
          ctx.cwd,
          params.id,
          { ...params, signal },
          notify,
        );
        const line = runResultLine(r);
        const text = truncateHead(`${line}\n${r.summary ?? ""}`.trimEnd(), {
          maxBytes: DEFAULT_MAX_BYTES,
        }).content;
        if (!r.ok) throw new Error(text);
        return { content: [{ type: "text", text }], details: { text, result: { ...r } } };
      } catch (err) {
        // ensure structured cards errors stay readable
        if (err instanceof Error && err.message) throw err;
        throw new Error(formatError(err));
      } finally {
        endWork();
        if (ctx.hasUI) {
          try {
            ctx.ui.setStatus("cards", idleStatus(session));
          } catch {
            /* stale ctx after session replacement/reload */
          }
        }
      }
    },
    renderCall(args: Record<string, unknown>, theme: Theme) {
      return new Text(
        theme.fg("accent", theme.bold("cards_work")) + theme.fg("dim", ` ${String(args.id ?? "")}`),
        0,
        0,
      );
    },
    renderResult(result: { details?: unknown }, options: { expanded: boolean }, theme: Theme) {
      const d = result.details as { text?: string } | undefined;
      const text = d?.text ?? "";
      const shown = options.expanded ? text : (text.split("\n")[0] ?? "");
      return new Text(theme.fg("dim", shown), 0, 0);
    },
  });
}
