// Interactive board component (spec §6.1, card 5). Full-screen via
// ctx.ui.custom in TUI mode; the caller falls back to the text board in
// rpc/print/json. Actions needing a dialog (comment/new/edit) close the
// component and are re-opened by openBoard's action loop.
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, matchesKey } from "@earendil-works/pi-tui";
import type { CardsClient } from "./client.ts";
import { cardDetailStyled } from "./board-detail.ts";
import { BoardModel, defaultMatch, visibleLanes, type Lane } from "./board-model.ts";
import {
  MAX_DETAIL_ROWS,
  renderDetail,
  renderFooter,
  renderHelp,
  renderInput,
  renderLaneLine,
  renderList,
  renderPicker,
  renderTabs,
  type Palette,
} from "./board-view.ts";
import { SseStream } from "./sse.ts";
import { shortId, type SessionState } from "./session.ts";
import type { CardsConfig } from "./config.ts";

/** Actions handed back to openBoard's dialog loop. */
export type BoardAction =
  | { kind: "comment"; cardId: string }
  | { kind: "new" }
  | { kind: "edit-description"; cardId: string }
  | { kind: "work"; cardId: string }
  | { kind: "export" };

interface BoardDeps {
  session: SessionState;
  client: CardsClient;
  boardId: string;
  boardName: string;
  /** Optional override for the durable SSE cursor (test seam). */
  initialSseCursor?: number;
  /** Skip the /v1/events catch-up + post-SSE reconcile (test / serverless). */
  deferCatchUp?: boolean;
  transitions: Record<string, string[]>;
  done: (action: BoardAction | null) => void;
}
function paletteFrom(theme: Theme): Palette {
  return {
    accent: (s) => theme.fg("accent", s),
    dim: (s) => theme.fg("dim", s),
    muted: (s) => theme.fg("muted", s),
    green: (s) => theme.fg("success", s),
    warn: (s) => theme.fg("warning", s),
    purple: (s) => theme.fg("accent", theme.bold(s)),
    bold: (s) => theme.bold(s),
    underline: (s) => theme.underline(s),
    selectedBg: theme.getBgAnsi("selectedBg"),
  };
}

export class CardsBoardComponent {
  private readonly model = new BoardModel();
  private readonly p: Palette;
  private readonly deps: BoardDeps;
  private readonly theme: Theme;
  private readonly invalidateFn: () => void;
  private sse?: SseStream;
  private loading = true;
  private lastReload = 0;
  private disposed = false;
  private columns: string[] = [];
  private lastWidth = 80;
  /**
   * Most recent durable SSE id the component has observed (or been told to
   * start from). Persisted so a reconnect sends Last-Event-ID, and so the
   * paged /v1/events catch-up has a starting cursor.
   */
  private durableSseCursor?: number;

  constructor(deps: BoardDeps, theme: Theme, invalidateFn: () => void) {
    this.deps = deps;
    this.theme = theme;
    this.invalidateFn = invalidateFn;
    this.p = paletteFrom(theme);
    this.durableSseCursor = deps.initialSseCursor;
    this.model.refreshHint = deps.session.mode === "http" ? "sse" : "manual";
    this.model.detailPageSize = MAX_DETAIL_ROWS;
    void this.reload();
    if (!deps.deferCatchUp) this.catchUpThenStream();
  }

  invalidate(): void {
    this.invalidateFn();
  }

  dispose(): void {
    this.disposed = true;
    this.sse?.close();
  }

  private async reload(): Promise<void> {
    const { client, boardId } = this.deps;
    try {
      const ws = await client.workspace();
      const board = (ws.boards ?? {})[this.deps.boardId] as { columns?: string[] } | undefined;
      const columns = board?.columns ?? [];
      this.columns = columns;
      const lanes: Lane[] = [];
      for (const col of columns) {
        lanes.push({ id: col, cards: await client.listCards({ board_id: boardId, status: col }) });
      }
      this.model.setLanes(lanes);
      this.deps.session.refreshShortIds(lanes.flatMap((l) => l.cards));
      this.loading = false;
      this.model.say("");
    } catch (err) {
      this.loading = false;
      this.model.say(`load failed: ${(err as Error).message}`);
    }
    if (!this.disposed) this.invalidate();
  }

  /**
   * Durable live-refresh sequence (cards c3d8546):
   *  1. page /v1/events from the durable cursor → reload any affected lanes
   *  2. open SSE (Last-Event-ID from the cursor)
   *  3. once SSE is open, page /v1/events ONCE more from the cursor we
   *     just observed on the wire, to close the feed↔live handoff race
   *     (docs/events/integration.md:290-329).
   *
   * If SSE dies, the user can press 'r' to reload. The retry-with-
   * Last-Event-ID path lives in reconnectSse below (best-effort, 2 retries).
   */
  private catchUpThenStream(): void {
    if (this.deps.session.mode !== "http" || !this.deps.session.url) return;
    const url = this.deps.session.url;
    const boardId = this.deps.boardId;
    const actor = this.deps.session.actor;
    void (async () => {
      try {
        const { pageAllEvents } = await import("./events-feed.ts");
        for await (const ev of pageAllEvents({ baseUrl: url, since: this.durableSseCursor, boardId, actor })) {
          if (this.disposed) return;
          this.durableSseCursor = Math.max(this.durableSseCursor ?? 0, ev.id);
        }
        await this.reload();
      } catch (err) {
        if (this.disposed) return;
        this.model.say(`event-feed catch-up failed: ${(err as Error).message}`);
        this.invalidate();
      }
      if (this.disposed) return;
      this.openSse();
      // Post-SSE reconcile: the server may have written a fact between
      // our last catch-up and the moment SSE opened. Page once more from
      // the latest durable id we have (pageAllEvents no-ops if the
      // server has nothing past the cursor).
      try {
        const { pageAllEvents } = await import("./events-feed.ts");
        for await (const ev of pageAllEvents({ baseUrl: url, since: this.durableSseCursor, boardId, actor })) {
          if (this.disposed) return;
          this.durableSseCursor = Math.max(this.durableSseCursor ?? 0, ev.id);
        }
        await this.reload();
      } catch {
        // Post-SSE reconcile is best-effort; the live stream will pick
        // up future facts regardless. Don't surface this in the UI.
      }
    })();
  }

  private openSse(): void {
    if (this.disposed) return;
    if (this.deps.session.mode !== "http" || !this.deps.session.url) return;
    const url = `${this.deps.session.url}/v1/events/stream?board_id=${encodeURIComponent(this.deps.boardId)}`;
    const cursor = this.durableSseCursor !== undefined ? String(this.durableSseCursor) : undefined;
    this.sse = new SseStream({
      url,
      lastEventId: cursor,
      onEvent: (e) => {
        // SseStream already filters id-less frames; we just take the
        // highest durable id we've seen on the wire.
        if (e.id !== undefined && e.id !== "") {
          const n = Number(e.id);
          if (Number.isFinite(n) && n > (this.durableSseCursor ?? 0)) this.durableSseCursor = n;
        }
        const now = Date.now();
        if (now - this.lastReload < 400) return; // debounce bursts
        this.lastReload = now;
        void this.reload();
      },
      onEnd: () => {
        if (this.disposed) return;
        this.reconnectSse(2);
      },
    });
    this.sse.start();
  }

  private reconnectSse(retriesLeft: number): void {
    if (this.disposed) return;
    if (retriesLeft <= 0) {
      this.model.refreshHint = "manual";
      this.model.say("SSE offline — press r to refresh");
      this.invalidate();
      return;
    }
    setTimeout(() => {
      if (this.disposed) return;
      // Open again with the durable cursor (it survives the drop frame).
      this.openSse();
    }, 1000);
  }
  // ---------- async actions (fire-and-forget from handleInput) ----------

  private async statusMove(): Promise<void> {
    const card = this.model.selectedCard();
    if (!card) return;
    const targets = this.deps.transitions[card.status] ?? [];
    if (!this.model.startPick(targets)) {
      this.model.say(`no declared transitions from ${card.status}`);
      this.invalidate();
      return;
    }
    this.invalidate();
  }

  private async confirmStatusMove(): Promise<void> {
    const card = this.model.selectedCard();
    const target = this.model.confirmPick();
    if (!card || !target) {
      this.invalidate();
      return;
    }
    try {
      await this.deps.client.updateCard(card.id, { status: target }, card.version);
      this.model.say(`${shortId(card.id)} → ${target}`);
      await this.reload();
    } catch (err) {
      this.model.say((err as Error).message);
      this.invalidate();
    }
  }

  private async claimOrRelease(): Promise<void> {
    const card = this.model.selectedCard();
    if (!card) return;
    const { client, session } = this.deps;
    try {
      if (!card.owner) {
        await client.claim(card.id, card.version);
        this.model.say(`${shortId(card.id)} claimed by ${session.actor}`);
      } else if (card.owner === session.actor) {
        if (session.mode !== "http") {
          this.model.say("release needs the HTTP backend (no CLI verb)");
          this.invalidate();
          return;
        }
        await client.release(card.id, card.version);
        this.model.say(`${shortId(card.id)} released`);
      } else {
        this.model.say(`owned by ${card.owner}`);
        this.invalidate();
        return;
      }
      await this.reload();
    } catch (err) {
      this.model.say((err as Error).message);
      this.invalidate();
    }
  }

  private async setOwner(owner: string): Promise<void> {
    const card = this.model.selectedCard();
    if (!card) return;
    try {
      await this.deps.client.updateCard(card.id, { owner }, card.version);
      this.model.say(`${shortId(card.id)} owner → ${owner || "-"}`);
      await this.reload();
    } catch (err) {
      this.model.say((err as Error).message);
      this.invalidate();
    }
  }

  /** Shared card actions available from browse and detail. Returns true if handled. */
  private handleCardAction(data: string): boolean {
    const m = this.model;
    if (data === "s") {
      void this.statusMove();
      return true;
    }
    if (data === "o") {
      m.startInput("owner");
      return true;
    }
    if (data === "m") {
      void this.claimOrRelease();
      return true;
    }
    if (data === "c") {
      const card = m.selectedCard();
      if (card) this.deps.done({ kind: "comment", cardId: card.id });
      return true;
    }
    if (data === "e") {
      const card = m.selectedCard();
      if (card) this.deps.done({ kind: "edit-description", cardId: card.id });
      return true;
    }
    if (data === "w") {
      const card = m.selectedCard();
      if (card) this.deps.done({ kind: "work", cardId: card.id });
      return true;
    }
    return false;
  }

  private quit(): void {
    this.deps.done(null);
  }

  // ---------- Component contract ----------

  handleInput(data: string): void {
    if (this.loading) return;
    const m = this.model;

    if (m.mode === "input") {
      if (matchesKey(data, "return")) {
        const purpose = m.inputPurpose;
        const value = m.confirmInput();
        if (purpose === "owner") void this.setOwner(value);
      } else if (matchesKey(data, "escape")) {
        m.closeOverlay();
      } else if (matchesKey(data, "backspace")) {
        m.inputBackspace();
      } else {
        const ch = decodeKittyPrintable(data) ?? (data.length === 1 && data >= " " ? data : undefined);
        if (ch) m.inputChar(ch);
      }
      this.invalidate();
      return;
    }

    if (m.mode === "pick-status") {
      if (matchesKey(data, "return")) void this.confirmStatusMove();
      else if (matchesKey(data, "escape")) m.closeOverlay();
      else if (data === "j" || matchesKey(data, "down")) m.down();
      else if (data === "k" || matchesKey(data, "up")) m.up();
      else if (data.length === 1 && data >= "1" && data <= "9") {
        const idx = Number(data) - 1;
        if (idx < m.pickOptions.length) {
          m.pickIdx = idx;
          void this.confirmStatusMove();
        }
      }
      this.invalidate();
      return;
    }

    if (m.mode === "help") {
      if (matchesKey(data, "escape") || data === "q" || data === "?") m.closeOverlay();
      this.invalidate();
      return;
    }

    if (m.mode === "detail") {
      if (matchesKey(data, "escape")) m.closeOverlay();
      else if (data === "q") m.closeOverlay();
      else if (data === "j" || matchesKey(data, "down")) m.down();
      else if (data === "k" || matchesKey(data, "up")) m.up();
      else if (this.handleCardAction(data)) {
        /* status/comment/edit/claim/work */
      }
      this.invalidate();
      return;
    }

    // browse
    if (data === "q" || matchesKey(data, "ctrl+c")) {
      this.quit();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (m.filter !== "") m.clearFilter();
      else {
        this.quit();
        return;
      }
    } else if (data === "h" || matchesKey(data, "left")) m.left();
    else if (data === "l" || matchesKey(data, "right")) m.right();
    else if (data === "j" || matchesKey(data, "down")) m.down();
    else if (data === "k" || matchesKey(data, "up")) m.up();
    else if (matchesKey(data, "return")) {
      const card = m.selectedCard();
      if (card) m.openDetail(cardDetailStyled(card, this.lastWidth, this.deps.session.actor, this.p));
    } else if (data === "/") {
      m.startInput("filter");
    } else if (data === "r") {
      void this.reload();
    } else if (data === "n") {
      this.deps.done({ kind: "new" });
    } else if (data === "g") {
      this.deps.done({ kind: "export" });
    } else if (data === "?") {
      m.mode = "help";
    } else {
      this.handleCardAction(data);
    }
    this.invalidate();
  }

  render(width: number): string[] {
    const m = this.model;
    this.lastWidth = width;
    if (this.loading) return ["", this.p.dim("  loading board…")];
    if (m.mode === "help") return [...renderHelp(this.p), ...renderFooter(m, this.p)];
    if (m.mode === "detail") return [...renderDetail(m, width, this.p), ...renderFooter(m, this.p)];
    if (m.mode === "pick-status") {
      const card = m.selectedCard();
      return [
        ...renderPicker(m, `move #${card ? shortId(card.id) : ""}  ${card?.status ?? "?"} →`, this.p),
        ...renderFooter(m, this.p),
      ];
    }
    const lanes = visibleLanes(m, defaultMatch);
    const activeLane = lanes[Math.min(m.laneIdx, lanes.length - 1)] ?? { id: "?", cards: [] };
    const backend =
      this.deps.session.mode === "http"
        ? (this.deps.session.url ?? "http")
        : `cli · ${this.deps.session.workspaceDir}`;
    const lines = [
      this.p.accent(this.p.bold(` ${this.deps.boardName}`)) + this.p.dim(`  ${backend}`),
      renderTabs(m, this.p, width),
      renderLaneLine(m, activeLane, this.p),
      ...renderList(m, activeLane, this.columns, this.deps.session.actor, width, this.p),
    ];
    if (m.mode === "input") lines.push(renderInput(m, this.p));
    lines.push(...renderFooter(m, this.p));
    return lines;
  }
}

/**
 * Open the interactive board, running the close-reopen dialog loop for
 * comment/new/edit-description actions. Returns when the user quits.
 */
export async function openBoard(
  pi: ExtensionAPI,
  session: SessionState,
  cfg: CardsConfig,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const client = session.client;
  if (!client) {
    ctx.ui.notify("cards: not connected — run /cards connect first", "error");
    return;
  }
  const ws = await client.workspace();
  const boards = (ws.boards ?? {}) as Record<
    string,
    { name?: string; columns?: string[]; transitions?: Record<string, string[]>; card_type_ids?: string[] }
  >;
  const boardId = session.board ?? cfg.board ?? Object.keys(boards)[0];
  const board = boards[boardId];
  if (!board) {
    ctx.ui.notify(`cards: no board "${boardId}"`, "error");
    return;
  }
  const transitions = board.transitions ?? {};
  const firstColumn = board.columns?.[0];

  for (;;) {
    const action = await ctx.ui.custom<BoardAction | null>((_tui, theme, _kb, done) => {
      const component = new CardsBoardComponent(
        { session, client, boardId, boardName: board.name ?? boardId, transitions, done },
        theme,
        () => _tui.requestRender(),
      );
      return component as unknown as import("@earendil-works/pi-tui").Component & { dispose?(): void };
    });

    if (action === null || action === undefined) return;

    if (action.kind === "comment") {
      const body = await ctx.ui.editor(`Comment on ${shortId(action.cardId)} (markdown):`, "");
      if (body && body.trim() !== "") {
        try {
          await client.addComment(action.cardId, body);
          ctx.ui.notify("comment added", "info");
        } catch (err) {
          ctx.ui.notify(`comment failed: ${(err as Error).message}`, "error");
        }
      }
    } else if (action.kind === "new") {
      const typeIds = board.card_type_ids ?? Object.keys((ws.card_types ?? {}) as Record<string, unknown>);
      const typeId = await ctx.ui.select("Card type:", typeIds);
      if (!typeId) continue;
      const title = await ctx.ui.input("Title:");
      if (!title) continue;
      const description = await ctx.ui.editor("Description:", "");
      const branch = await ctx.ui.input("Branch:", "feat/");
      try {
        const fields: Record<string, unknown> = {};
        if (description && description.trim() !== "") fields.description = description;
        if (branch && branch.trim() !== "") fields.branch = branch;
        const card = await client.createCard({ type_id: typeId, title, fields, status: firstColumn });
        ctx.ui.notify(`created ${shortId(card.id)}`, "info");
      } catch (err) {
        ctx.ui.notify(`create failed: ${(err as Error).message}`, "error");
      }
    } else if (action.kind === "work") {
      const ok = await ctx.ui.confirm(
        `work ${shortId(action.cardId)}`,
        "Claim this card and run a subagent on it?\n\nProgress streams above the editor (/runners to inspect). This can take minutes.",
      );
      if (!ok) {
        ctx.ui.notify("work cancelled", "info");
      } else {
        const {
          runWorkById,
          runResultLine,
          idleStatus,
          bindWorkUi,
          beginWork,
          endWork,
          activeWork,
        } = await import("./work-register.ts");
        const { formatError } = await import("./format.ts");
        const { runners } = await import("./runner-registry.ts");
        if (!beginWork("single", action.cardId)) {
          const cur = activeWork();
          const secs = cur ? Math.round((Date.now() - cur.startedAt) / 1000) : 0;
          ctx.ui.notify(
            `work is already running (${cur?.label ?? "?"}, ${secs}s) — /runners to watch`,
            "warning",
          );
        } else {
          try {
            bindWorkUi(ctx);
            idleStatus(session);
            ctx.ui.setStatus("cards", `starting work on ${shortId(action.cardId)}…`);
            const r = await runWorkById(session, cfg, ctx.cwd, action.cardId, {}, (msg) => {
              if (runners.active().length === 0) ctx.ui.setStatus("cards", msg);
            });
            ctx.ui.notify(runResultLine(r), r.ok ? "info" : "error");
          } catch (err) {
            ctx.ui.notify(`work failed: ${formatError(err)}`, "error");
          } finally {
            endWork();
            ctx.ui.setStatus("cards", idleStatus(session));
          }
        }
      }
    } else if (action.kind === "export") {
      try {
        const { runExport } = await import("./sync-register.ts");
        const res = await runExport(session, cfg);
        ctx.ui.notify(`cards: ${res.message}`, res.committed ? "info" : "warning");
      } catch (err) {
        ctx.ui.notify(`cards: export failed (${(err as Error).message})`, "error");
      }
    } else if (action.kind === "edit-description") {
      const card = await client.getCard(action.cardId);
      const current = typeof card.fields.description === "string" ? card.fields.description : "";
      const next = await ctx.ui.editor(`Edit description — ${shortId(card.id)}:`, current);
      if (next !== undefined && next !== current) {
        try {
          await client.updateCard(card.id, { fields: { description: next } }, card.version);
          ctx.ui.notify("description updated", "info");
        } catch (err) {
          ctx.ui.notify(`update failed: ${(err as Error).message}`, "error");
        }
      }
    }
  }
}
