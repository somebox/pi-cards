// Read tools: cards_list, cards_get, cards_search (spec §6.3 rows 1-3).
// Static schemas (typed per-type tools are card 8). All output truncated to
// pi's limits; structured cards errors thrown verbatim for LLM self-correction.
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  type ExtensionAPI,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { cardDetail, cardRows, formatError } from "./format.ts";
import { checkBacklogSnapshot } from "./resolve.ts";
import { formatSessionStatus, requireClient, type SessionState } from "./session.ts";

/** Rethrow any failure with structured content visible to the LLM. */
export function asToolError(err: unknown): never {
  throw new Error(formatError(err));
}

/** Truncate tool output to pi's limits, noting truncation. */
export function toolText(text: string): { content: Array<{ type: "text"; text: string }> } {
  const t = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  const suffix = t.truncated ? "\n[truncated — narrow the filter or get one card]" : "";
  return { content: [{ type: "text", text: t.content + suffix }] };
}

function renderToolCall(name: string) {
  return (args: object, theme: Theme) => {
    const summary = Object.entries(args as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(" ");
    return new Text(
      theme.fg("accent", theme.bold(name)) + (summary ? theme.fg("dim", ` ${summary}`) : ""),
      0,
      0,
    );
  };
}

function renderToolResult(
  result: { details?: { text?: string } },
  options: { expanded: boolean },
  theme: Theme,
) {
  const text = result.details?.text ?? "";
  const shown = options.expanded ? text : (text.split("\n")[0] ?? "");
  return new Text(theme.fg("dim", shown), 0, 0);
}

export function registerReadTools(pi: ExtensionAPI, session: SessionState): void {
  pi.registerTool({
    name: "cards_list",
    label: "Cards List",
    description:
      "List cards from the Cards workspace as compact rows (short-id, status, owner, title, tags). Filter by board, status, owner, or type.",
    promptSnippet: "List board cards with optional board/status/owner/type filters",
    promptGuidelines: [
      "Use cards_list to see the board before creating or updating cards — never guess card ids or statuses.",
    ],
    parameters: Type.Object({
      board_id: Type.Optional(Type.String({ description: "Board id (default: workspace default board)" })),
      status: Type.Optional(Type.String({ description: "Column/status filter, e.g. todo, in_progress" })),
      owner: Type.Optional(Type.String({ description: "Owner filter" })),
      type_id: Type.Optional(Type.String({ description: "Card type filter" })),
      limit: Type.Optional(Type.Number({ description: "Max cards (default server-side)" })),
    }),
    async execute(_id, params) {
      try {
        const client = requireClient(session);
        const cards = await client.listCards({
          board_id: params.board_id ?? session.board,
          status: params.status,
          owner: params.owner,
          type_id: params.type_id,
          limit: params.limit,
        });
        session.refreshShortIds(cards);
        let text = cardRows(cards);
        if (
          cards.length === 0 &&
          !params.status &&
          !params.owner &&
          !params.type_id &&
          session.workspaceDir
        ) {
          const snap = checkBacklogSnapshot(session.workspaceDir);
          if (snap) {
            const cli = session.lastResolution?.bin.resolvedPath ?? "cards";
            text +=
              `\nnote: live DB has 0 cards, but ${snap.file} contains ${snap.lines} line(s). ` +
              `Import it with: ${cli} import --workspace "${session.workspaceDir}" --in "${snap.file}"`;
          }
        }
        return { ...toolText(text), details: { text } };
      } catch (err) {
        asToolError(err);
      }
    },
    renderCall: renderToolCall("cards_list"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_get",
    label: "Cards Get",
    description:
      "Get one card by id (full card_<32hex> or leading-8 short id): all fields, links, comments, and the current version (needed before any update).",
    promptSnippet: "Get one card with fields, links, comments, and version",
    promptGuidelines: [
      "Use cards_get before cards_update: the returned version is required for the optimistic-concurrency patch.",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Full card id or leading-8 short id" }),
    }),
    async execute(_id, params) {
      try {
        const client = requireClient(session);
        const card = await client.getCard(params.id);
        session.refreshShortIds([card]);
        const text = cardDetail(card);
        return { ...toolText(text), details: { text, version: card.version } };
      } catch (err) {
        asToolError(err);
      }
    },
    renderCall: renderToolCall("cards_get"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_search",
    label: "Cards Search",
    description: "Full-text search across card titles, fields, and comments. Returns compact rows.",
    promptSnippet: "Full-text search cards",
    promptGuidelines: ["Use cards_search to find cards by keyword before referencing or linking them."],
    parameters: Type.Object({
      q: Type.String({ description: "Search query (FTS)" }),
      limit: Type.Optional(Type.Number({ description: "Max results" })),
    }),
    async execute(_id, params) {
      try {
        const client = requireClient(session);
        const cards = await client.searchCards(params.q);
        const limited = params.limit !== undefined ? cards.slice(0, params.limit) : cards;
        session.refreshShortIds(limited);
        const text = cardRows(limited);
        return { ...toolText(text), details: { text } };
      } catch (err) {
        asToolError(err);
      }
    },
    renderCall: renderToolCall("cards_search"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_status",
    label: "Cards Status",
    description:
      "Report the current Cards workspace, backend mode (CLI or HTTP), binary availability, actor, and setup/connection instructions if no workspace is connected. Never throws not_connected.",
    promptSnippet: "Check Cards workspace/backend connection status and setup instructions",
    promptGuidelines: [
      "Use cards_status to check whether this repo has a Cards workspace. If cards_status or cards_list reports not_connected (no workspace), stop immediately — do not search other repos, run find, or inspect other databases; report the status and setup steps to the user.",
    ],
    parameters: Type.Object({}),
    async execute() {
      const text = formatSessionStatus(session);
      return { ...toolText(text), details: { text, connected: Boolean(session.client) } };
    },
    renderCall: renderToolCall("cards_status"),
    renderResult: renderToolResult,
  });
}
