// /cards command: text board + subcommands (spec §6.1).
// Interactive board component lands in card 5; this is the mode-safe surface
// for tui (transcript), rpc, print, and json modes.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { CardsError } from "./client.ts";
import { loadConfig, type CardsConfig } from "./config.ts";
import { cardDetail, cardRows, compactRow } from "./format.ts";
import { requireClient, resolveSession, session, type SessionState } from "./session.ts";

const SUBCOMMANDS = ["board", "show", "search", "use", "connect", "export", "work"];

/** Emit long text: transcript message in UI modes, stdout in print/json. */
function emit(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  text: string,
): void {
  if (ctx.hasUI) {
    pi.sendMessage({ customType: "cards-text", content: text, display: true });
  } else {
    console.log(text);
  }
}

function notifyOrPrint(ctx: ExtensionCommandContext, msg: string, kind: "info" | "warning" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(msg, kind);
  else console.log(msg);
}

async function boardText(s: SessionState, cfg: CardsConfig): Promise<string> {
  const client = requireClient(s);
  const ws = await client.workspace();
  const boards = (ws.boards ?? {}) as Record<string, { id?: string; name?: string; columns?: string[] }>;
  const ids = Object.keys(boards);
  if (ids.length === 0) return "(no boards in workspace)";
  const boardId = s.board ?? cfg.board ?? ids[0];
  const board = boards[boardId];
  if (!board) {
    throw new CardsError("not_found", `no board "${boardId}" [valid: ${ids.join(", ")}]`);
  }
  const lines: string[] = [`board: ${board.name ?? boardId} (${s.mode === "http" ? s.url : `cli · ${s.workspaceDir}`})`];
  for (const col of board.columns ?? []) {
    const cards = await client.listCards({ board_id: boardId, status: col });
    s.refreshShortIds(cards);
    lines.push("", `== ${col.toUpperCase()} (${cards.length}) ==`);
    for (const c of cards) lines.push(compactRow(c));
  }
  return lines.join("\n");
}

async function showCard(s: SessionState, id: string): Promise<string> {
  const client = requireClient(s);
  const card = await client.getCard(id);
  s.refreshShortIds([card]);
  return cardDetail(card);
}

async function handle(
  pi: ExtensionAPI,
  s: SessionState,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const cfg = loadConfig(ctx.cwd);
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = parts[0] ?? "";
  const rest = parts.slice(1);

  try {
    if (sub === "") {
      if (ctx.mode === "tui") {
        const { openBoard } = await import("./board-ui.ts");
        await openBoard(pi, s, cfg, ctx);
      } else {
        emit(pi, ctx, await boardText(s, cfg));
      }
      return;
    }
    if (sub === "connect") {
      await resolveSession(s, ctx.cwd, cfg, rest[0] ? { urlOverride: rest[0] } : {});
      notifyOrPrint(
        ctx,
        `cards: connected (${s.mode === "http" ? s.url : `cli · ${s.workspaceDir}`}) as ${s.actor}`,
        "info",
      );
      return;
    }
    if (sub === "board") {
      if (rest.length === 0) {
        emit(pi, ctx, await boardText(s, cfg));
        return;
      }
      s.board = rest[0];
      notifyOrPrint(ctx, `cards: board set to ${rest[0]}`, "info");
      emit(pi, ctx, await boardText(s, cfg));
      return;
    }
    if (sub === "show") {
      if (!rest[0]) throw new CardsError("validation_failed", "usage: /cards show <id>");
      emit(pi, ctx, await showCard(s, rest[0]));
      return;
    }
    if (sub === "search") {
      const q = rest.join(" ");
      if (!q) throw new CardsError("validation_failed", "usage: /cards search <query>");
      const client = requireClient(s);
      const cards = await client.searchCards(q);
      s.refreshShortIds(cards);
      if (ctx.hasUI && cards.length > 0) {
        const pick = await ctx.ui.select(
          `search "${q}" — ${cards.length} result(s)`,
          cards.map((c) => compactRow(c)),
        );
        if (pick) {
          const short = pick.split(" ")[0];
          const full = s.shortIds.get(short) ?? short;
          emit(pi, ctx, await showCard(s, full));
        }
      } else {
        emit(pi, ctx, cardRows(cards));
      }
      return;
    }
    if (sub === "use") {
      if (!rest[0]) throw new CardsError("validation_failed", "usage: /cards use <id>");
      const { useCard } = await import("./context.ts");
      await useCard(pi, s, rest[0]);
      return;
    }
    if (sub === "work") {
      // /cards work <id> [--force] [--keep] | /cards work --todo [--limit N] [--yes] [--status S]
      const flags = new Set(rest.filter((a) => a.startsWith("--") && !a.includes(" ")));
      const flagValue = (name: string): string | undefined => {
        const i = rest.indexOf(name);
        return i !== -1 ? rest[i + 1] : undefined;
      };
      const positional = rest.filter((a) => !a.startsWith("--") && a !== flagValue("--limit") && a !== flagValue("--status"));
      const { runWorkById, runWorkBatch, runResultLine } = await import("./work-register.ts");
      const notify = (msg: string) => {
        if (ctx.hasUI) ctx.ui.setStatus("cards", msg);
      };
      if (flags.has("--todo")) {
        if (!ctx.hasUI && !flags.has("--yes")) {
          notifyOrPrint(ctx, "cards: /cards work --todo requires --yes in non-interactive modes", "error");
          return;
        }
        const limit = Number(flagValue("--limit") ?? cfg.work?.batchLimit ?? 3);
        const status = flagValue("--status") ?? "todo";
        if (ctx.hasUI) {
          const client = requireClient(s);
          const candidates = await client.listCards({ board_id: s.board, status, limit });
          const ok = await ctx.ui.confirm(
            `work ${status} lane`,
            `Run up to ${limit} card(s) sequentially?\n${candidates.map((c) => `  ${c.title}`).join("\n")}`,
          );
          if (!ok) return;
        }
        const { ran, stoppedReason } = await runWorkBatch(
          s,
          cfg,
          ctx.cwd,
          { status, limit },
          notify,
        );
        const text = [...ran.map(runResultLine), stoppedReason].filter(Boolean).join("\n");
        emit(pi, ctx, text || "(nothing ran)");
        return;
      }
      const id = positional[0];
      if (!id) throw new CardsError("validation_failed", "usage: /cards work <id> [--force] [--keep] | --todo [--limit N] [--yes]");
      const r = await runWorkById(
        s,
        cfg,
        ctx.cwd,
        id,
        { force: flags.has("--force"), keep: flags.has("--keep") },
        notify,
      );
      emit(pi, ctx, `${runResultLine(r)}${r.summary ? `\n${r.summary}` : ""}`);
      return;
    }
    if (sub === "export") {
      const { runExport } = await import("./sync-register.ts");
      requireClient(s); // loud not_connected when unresolved
      const res = await runExport(s, cfg);
      emit(pi, ctx, `cards: ${res.message}`);
      return;
    }
    throw new CardsError(
      "validation_failed",
      `unknown subcommand "${sub}" [valid: ${SUBCOMMANDS.join(", ")}]`,
    );
  } catch (err) {
    if (err instanceof CardsError) {
      notifyOrPrint(ctx, `cards: ${err.code}: ${err.message}`, "error");
      return;
    }
    throw err;
  }
}

export function registerCardsCommand(pi: ExtensionAPI, s: SessionState = session): void {
  pi.registerCommand("cards", {
    description:
      "View the Cards workspace: /cards [board <id>] [show <id>] [search <q>] [connect [url]] — board UI and card execution land per the pi-cards series",
    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      // Union of subcommands and cached short-ids, prefix-filtered.
      const items: AutocompleteItem[] = [
        ...SUBCOMMANDS.map((c) => ({ value: c, label: c })),
        ...[...s.shortIds.keys()].map((id) => ({
          value: id,
          label: id,
          description: s.shortIds.get(id),
        })),
      ].filter((i) => i.value.startsWith(prefix));
      return items.length > 0 ? items : null;
    },
    handler: (args, ctx) => handle(pi, s, args, ctx),
  });
}
