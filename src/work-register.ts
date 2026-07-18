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
import { requireClient, type SessionState } from "./session.ts";
import {
  boardIntrospection,
  runBatch,
  runCard,
  workDeps,
  type RunResult,
} from "./work.ts";

/** Run one card by id with the real subagent spawner. */
export async function runWorkById(
  session: SessionState,
  cfg: CardsConfig,
  cwd: string,
  id: string,
  opts: { force?: boolean; keep?: boolean },
  notify?: (msg: string) => void,
): Promise<RunResult> {
  const client = requireClient(session);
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
  const introspection = await boardIntrospection(client, session, cfg);
  const deps = workDeps(session, client, cfg, cwd, introspection, notify);
  return runBatch(deps, opts);
}

/** Human-readable one-liner for a finished run. */
export function runResultLine(r: RunResult): string {
  const bits = [
    r.ok ? "✓" : "✗",
    r.cardId.slice(5, 13),
    r.transition ? `→ ${r.transition}` : "",
    r.workLogAppended ? "worklog" : "",
    r.commentPosted ? "comment" : "",
    r.released ? "released" : "",
    r.error ? `(${r.error})` : "",
  ].filter(Boolean);
  return bits.join(" ");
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
    async execute(_id, params, _signal, onUpdate, ctx) {
      const cfg = loadConfig(ctx.cwd);
      const notify = (msg: string) => {
        onUpdate?.({ content: [{ type: "text", text: msg }], details: {} });
        if (ctx.hasUI) ctx.ui.setStatus("cards", msg);
      };
      const r = await runWorkById(session, cfg, ctx.cwd, params.id, params, notify);
      if (ctx.hasUI) {
        ctx.ui.setStatus(
          "cards",
          session.mode === "http" ? `cards · ${session.url}` : `cards · cli · ${session.workspaceDir}`,
        );
      }
      const line = runResultLine(r);
      const text = truncateHead(`${line}\n${r.summary ?? ""}`, { maxBytes: DEFAULT_MAX_BYTES }).content;
      if (!r.ok) throw new Error(text);
      return { content: [{ type: "text", text }], details: { text, result: { ...r } } };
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
