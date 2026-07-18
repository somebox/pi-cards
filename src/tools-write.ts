// Write tools: cards_create, cards_update, cards_comment, cards_append_entry,
// cards_claim, cards_release, cards_take_next (spec §6.3 rows 4-9).
// Handlers are exported separately from registration so unit tests can drive
// them without a pi runtime. Write honesty (§5.5) lives in CardsClient.
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  type ExtensionAPI,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { CardsError, type Card, type CreateCardInput, type TakeNextInput, type UpdateCardInput } from "./client.ts";
import { cardDetail, compactRow } from "./format.ts";
import { requireClient, type SessionState } from "./session.ts";
import { asToolError } from "./tools.ts";

function toolText(text: string): { content: Array<{ type: "text"; text: string }> } {
  const t = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  const suffix = t.truncated ? "\n[truncated]" : "";
  return { content: [{ type: "text", text: t.content + suffix }] };
}

/** Register the actor as a workspace user once per session (spec §5.4). */
export async function ensureActorRegistered(session: SessionState): Promise<void> {
  if (session.actorRegistered) return;
  const client = requireClient(session);
  await client.registerUser(session.actor, "agent", `pi (${session.actor})`);
  session.actorRegistered = true;
}

/** Exported handlers (unit-testable without pi). */
export const writeHandlers = {
  async create(session: SessionState, params: CreateCardInput): Promise<{ text: string; card?: Card }> {
    try {
      await ensureActorRegistered(session);
      const client = requireClient(session);
      const card = await client.createCard(params);
      session.refreshShortIds([card]);
      session.dirty = true;
      const prefix = params.dry_run ? "dry-run — would create:" : "created:";
      return { text: `${prefix}\n${cardDetail(card)}`, card };
    } catch (err) {
      asToolError(err);
    }
  },

  async update(
    session: SessionState,
    params: { id: string; version: number } & UpdateCardInput,
  ): Promise<{ text: string; card?: Card }> {
    try {
      await ensureActorRegistered(session);
      const client = requireClient(session);
      const { id, version, ...input } = params;
      const card = await client.updateCard(id, input, version);
      session.refreshShortIds([card]);
      const prefix = params.dry_run ? "dry-run — would update:" : "updated:";
      return { text: `${prefix}\n${cardDetail(card)}`, card };
    } catch (err) {
      asToolError(err);
    }
  },

  async comment(session: SessionState, params: { id: string; body: string }): Promise<{ text: string }> {
    try {
      await ensureActorRegistered(session);
      const client = requireClient(session);
      await client.addComment(params.id, params.body);
      return { text: `comment added to ${params.id} by ${session.actor}` };
    } catch (err) {
      asToolError(err);
    }
  },

  async appendEntry(
    session: SessionState,
    params: { id: string; field: string; entry: Record<string, unknown>; version: number },
  ): Promise<{ text: string }> {
    try {
      await ensureActorRegistered(session);
      const client = requireClient(session);
      await client.appendEntry(params.id, params.field, params.entry, params.version);
      return { text: `entry appended to ${params.id} field ${params.field}` };
    } catch (err) {
      asToolError(err);
    }
  },

  async claim(
    session: SessionState,
    params: { id: string; version: number; status?: string },
  ): Promise<{ text: string; card?: Card }> {
    try {
      await ensureActorRegistered(session);
      const client = requireClient(session);
      const card = await client.claim(params.id, params.version, params.status);
      session.activeWorkCard = card.id;
      session.dirty = true;
      return { text: `claimed by ${session.actor}:\n${compactRow(card)}`, card };
    } catch (err) {
      asToolError(err);
    }
  },

  async release(
    session: SessionState,
    params: { id: string; version: number; status?: string },
  ): Promise<{ text: string; card?: Card }> {
    try {
      await ensureActorRegistered(session);
      const client = requireClient(session);
      const card = await client.release(params.id, params.version, params.status);
      return { text: `released:\n${compactRow(card)}`, card };
    } catch (err) {
      asToolError(err);
    }
  },

  async takeNext(
    session: SessionState,
    params: Partial<TakeNextInput>,
  ): Promise<{ text: string; card?: Card | null }> {
    try {
      await ensureActorRegistered(session);
      const client = requireClient(session);
      const input: TakeNextInput = {
        assign_to: params.assign_to ?? session.actor,
        status: params.status,
        type_id: params.type_id,
        board_id: params.board_id ?? session.board,
      };
      // {card:null} is ambiguous (raced vs empty) — re-issue once (api-surface §11).
      let card = await client.takeNext(input);
      if (card === null) card = await client.takeNext(input);
      if (card === null) {
        return { text: `no matching unowned card (filter: ${JSON.stringify(input)})`, card: null };
      }
      session.refreshShortIds([card]);
      return { text: `took and claimed by ${input.assign_to}:\n${cardDetail(card)}`, card };
    } catch (err) {
      asToolError(err);
    }
  },
};

function renderToolCall(name: string) {
  return (args: Record<string, unknown>, theme: Theme) => {
    const summary = Object.entries(args)
      .filter(([k, v]) => v !== undefined && v !== "" && k !== "fields" && k !== "entry" && k !== "body")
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

function done(text: string, extra?: Record<string, unknown>) {
  return { ...toolText(text), details: { text, ...extra } };
}

export function registerWriteTools(pi: ExtensionAPI, session: SessionState): void {
  pi.registerTool({
    name: "cards_create",
    label: "Cards Create",
    description:
      "Create a card. Required: type_id, title, and the type's required fields (e.g. programming-task needs fields.description and fields.branch). Validation errors list valid options — fix and retry once.",
    promptSnippet: "Create a card with type, title, fields, and tags",
    promptGuidelines: [
      "Use cards_create with dry_run:true first when unsure about field values — the error response names valid options.",
    ],
    parameters: Type.Object({
      type_id: Type.String({ description: "Card type, e.g. programming-task" }),
      title: Type.String(),
      fields: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "Field id → value" })),
      status: Type.Optional(Type.String({ description: "Initial column (default: board's first)" })),
      tags: Type.Optional(Type.Array(Type.String())),
      dry_run: Type.Optional(Type.Boolean({ description: "Validate only, don't persist" })),
    }),
    async execute(_id, params) {
      const { text, card } = await writeHandlers.create(session, params);
      return done(text, card ? { version: card.version } : {});
    },
    renderCall: renderToolCall("cards_create"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_update",
    label: "Cards Update",
    description:
      "Patch a card's fields/status/owner/tags. Requires the current version from cards_get. On version_conflict the client re-fetches and retries once automatically; a second conflict fails — get the card again.",
    promptSnippet: "Patch a card (version-checked, auto conflict retry)",
    promptGuidelines: [
      "Use cards_update only with a version read by cards_get in this turn; never invent a version number.",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Full or leading-8 short id" }),
      version: Type.Number({ description: "Current version from cards_get" }),
      title: Type.Optional(Type.String()),
      status: Type.Optional(Type.String({ description: "Must be a legal board transition" })),
      owner: Type.Optional(Type.String()),
      fields: Type.Optional(Type.Record(Type.String(), Type.Any())),
      tags: Type.Optional(Type.Array(Type.String(), { description: "Full replacement set" })),
      dry_run: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const { text, card } = await writeHandlers.update(session, params);
      return done(text, card ? { version: card.version } : {});
    },
    renderCall: renderToolCall("cards_update"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_comment",
    label: "Cards Comment",
    description: "Add a markdown comment to a card, attributed to the resolved actor.",
    promptSnippet: "Comment on a card",
    promptGuidelines: ["Use cards_comment for handoff notes and status context on a card."],
    parameters: Type.Object({
      id: Type.String(),
      body: Type.String({ description: "Markdown body" }),
    }),
    async execute(_id, params) {
      const { text } = await writeHandlers.comment(session, params);
      return done(text);
    },
    renderCall: renderToolCall("cards_comment"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_append_entry",
    label: "Cards Append Entry",
    description:
      "Append an entry to a repeating field (e.g. work_log). Requires current version. Entry shape comes from the type's item_fields (work_log: author, commit_hash, notes, timestamp).",
    promptSnippet: "Append a worklog/evidence entry to a repeating field",
    promptGuidelines: [
      "Use cards_append_entry to log work evidence (work_log) as you progress on a claimed card.",
    ],
    parameters: Type.Object({
      id: Type.String(),
      field: Type.String({ description: "Repeating field id, e.g. work_log" }),
      entry: Type.Record(Type.String(), Type.Any()),
      version: Type.Number(),
    }),
    async execute(_id, params) {
      const { text } = await writeHandlers.appendEntry(session, params);
      return done(text);
    },
    renderCall: renderToolCall("cards_append_entry"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_claim",
    label: "Cards Claim",
    description:
      "Atomically claim a card (sets owner to the resolved actor, optional status move). 409 means another actor owns it — the error names the owner.",
    promptSnippet: "Claim a card (CAS owner + optional status)",
    promptGuidelines: ["Use cards_claim before working a card so no other actor takes it."],
    parameters: Type.Object({
      id: Type.String(),
      version: Type.Number(),
      status: Type.Optional(Type.String({ description: "e.g. in_progress; must be a legal transition" })),
    }),
    async execute(_id, params) {
      const { text, card } = await writeHandlers.claim(session, params);
      return done(text, card ? { version: card.version } : {});
    },
    renderCall: renderToolCall("cards_claim"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_release",
    label: "Cards Release",
    description:
      "Release ownership of a claimed card. NOTE: requires the HTTP backend — the CLI backend has no release verb and returns unsupported_backend.",
    promptSnippet: "Release a claimed card (HTTP backend only)",
    promptGuidelines: ["Use cards_release to give up a claim without completing the card."],
    parameters: Type.Object({
      id: Type.String(),
      version: Type.Number(),
      status: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      const { text, card } = await writeHandlers.release(session, params);
      return done(text, card ? { version: card.version } : {});
    },
    renderCall: renderToolCall("cards_release"),
    renderResult: renderToolResult,
  });

  pi.registerTool({
    name: "cards_take_next",
    label: "Cards Take Next",
    description:
      "Pick and atomically claim the oldest matching unowned card (take-next). Defaults to status=todo on the current board, assigned to the resolved actor. Returns no-match text when the queue is empty.",
    promptSnippet: "Claim the next unowned card from a lane",
    promptGuidelines: [
      "Use cards_take_next to pull work from todo; the no-double-claim guarantee means a null result is safe to retry once.",
    ],
    parameters: Type.Object({
      status: Type.Optional(Type.String({ description: "Lane to pull from (default: board todo)" })),
      type_id: Type.Optional(Type.String()),
      board_id: Type.Optional(Type.String()),
      assign_to: Type.Optional(Type.String({ description: "Default: resolved actor" })),
    }),
    async execute(_id, params) {
      const { text, card } = await writeHandlers.takeNext(session, params);
      return done(text, card ? { version: card.version } : {});
    },
    renderCall: renderToolCall("cards_take_next"),
    renderResult: renderToolResult,
  });
}
