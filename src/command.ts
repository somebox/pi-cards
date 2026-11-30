// /cards command: text board + subcommands (spec §6.1).
// Interactive board component lands in card 5; this is the mode-safe surface
// for tui (transcript), rpc, print, and json modes.
import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { CardsError } from "./client.ts";
import { loadConfig, type CardsConfig } from "./config.ts";
import { cardDetail, cardRows, compactRow, formatError } from "./format.ts";
import { resolveCardsBin } from "./resolve.ts";
import { runners } from "./runner-registry.ts";
import {
  formatSessionStatus,
  requireClient,
  resolveSession,
  session,
  type SessionState,
} from "./session.ts";

const SUBCOMMANDS = ["board", "show", "search", "use", "connect", "status", "serve", "export", "work"];

/** Default port for `cards serve` (matches the binary's own default). */
const DEFAULT_SERVE_PORT = 8787;

/** Build a single-line fallback hint shown when explicit HTTP is unreachable.
 *  Kept central so session_start and /cards connect stay in sync. */
export function fallbackHint(s: SessionState): string | null {
  const fr = s.fallbackReason;
  if (!fr) return null;
  return `HTTP backend at ${fr.url} not reachable (${fr.reason}) — using CLI. To view the board in a browser: /cards serve [port]`;
}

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

/**
 * `/cards serve [port]` — spawn `cards serve` detached and print the URL.
 * CLI-first means the extension never needs a server, but the user may want
 * to view the board in a browser. We prefer the port from the session's
 * resolved URL (so a `cfg.url = http://127.0.0.1:9200` round-trips), then a
 * numeric arg, then the binary's own default (8787).
 *
 * Detached + unref'd: pi owns this terminal; the server runs in the
 * background. We briefly probe /v1/workspace to confirm it bound and pick
 * the right info/warning wording, but we never block more than ~2.5s.
 */
async function serveCommand(
  s: SessionState,
  rest: string[],
  ctx: ExtensionCommandContext,
): Promise<void> {
  let port: number | null = null;
  const arg = rest[0];
  if (arg && /^\d+$/.test(arg)) {
    port = Number(arg);
  } else if (s.url) {
    try {
      const parsed = new URL(s.url);
      if (parsed.port) port = Number(parsed.port);
    } catch {
      /* ignore malformed URL; fall through to default */
    }
  }
  const resolvedPort = port ?? DEFAULT_SERVE_PORT;
  const url = `http://127.0.0.1:${resolvedPort}/`;

  const bin = resolveCardsBin().bin;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(
      bin,
      ["serve", "--workspace", s.workspaceDir, "--port", String(resolvedPort)],
      { detached: true, stdio: "ignore", env: process.env },
    );
    child.on("error", (err) => {
      // ENOENT (no binary on PATH) or EACCES — surface synchronously since
      // the spawn promise below may have already returned.
      notifyOrPrint(ctx, `cards: failed to start server (${err.message})`, "error");
    });
    child.unref();
  } catch (err) {
    notifyOrPrint(ctx, `cards: failed to start server (${(err as Error).message})`, "error");
    return;
  }

  // Brief probe — confirms the server actually bound to the port. The
  // 200ms sleep gives cards serve a moment to listen before we ask.
  await new Promise((r) => setTimeout(r, 200));
  let bound = false;
  try {
    const res = await fetch(`${url}v1/workspace`, {
      signal: AbortSignal.timeout(2000),
    });
    bound = res.ok;
  } catch {
    bound = false;
  }

  const hint = `cards: server started — open ${url}`;
  if (bound) {
    notifyOrPrint(ctx, hint, "info");
  } else {
    notifyOrPrint(
      ctx,
      `${hint} (not yet responding — opening in a browser may take a moment; the spawn ${child.pid ?? "?"} is running)`,
      "warning",
    );
  }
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
    if (sub === "status") {
      emit(pi, ctx, formatSessionStatus(s));
      return;
    }
    if (sub === "connect") {
      const target = rest[0];
      const connectOpts = target
        ? /^https?:\/\//i.test(target)
          ? { urlOverride: target }
          : { workspaceOverride: target }
        : {};
      await resolveSession(s, ctx.cwd, cfg, connectOpts);
      // CLI-first: when explicit HTTP was unreachable, inform (not warn) and
      // point at /cards serve so the user can start the web UI without a
      // second failed /cards connect call.
      const hint = fallbackHint(s);
      if (hint) {
        notifyOrPrint(ctx, `cards: ${hint}`, "info");
        return;
      }
      notifyOrPrint(
        ctx,
        `cards: connected (${s.mode === "http" ? s.url : `cli · ${s.workspaceDir}`}) as ${s.actor}`,
        "info",
      );
      return;
    }
    if (sub === "serve") {
      await serveCommand(s, rest, ctx);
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
      await handleWork(pi, s, cfg, rest, ctx);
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
    notifyOrPrint(ctx, `cards: ${formatError(err)}`, "error");
  }
}

/**
 * `--inspect`: prefer the standalone Go inspector (a pure client of the
 * cards HTTP+SSE contract, in its own terminal pane — pi owns this one);
 * fall back to the compact `/runners` text summary when there's no server
 * URL or no way to build/launch the binary.
 */
async function openInspectView(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  s: SessionState,
): Promise<void> {
  if (s.mode === "http" && s.url) {
    try {
      const { launchInspector } = await import("./inspect-launch.ts");
      const res = await launchInspector(["--url", s.url]);
      notifyOrPrint(ctx, `cards: ${res.message}`, res.ok ? "info" : "warning");
      if (res.ok) return;
    } catch (err) {
      notifyOrPrint(ctx, `cards: inspector launch failed (${formatError(err)})`, "warning");
    }
  }
  // Fallback: the compact text status (serverless mode, or launch failed).
  const { runnersCommand } = await import("./runners-cmd.ts");
  await runnersCommand(pi, "", ctx);
}

/** Shared body for `/cards work …` and the `/work` alias. */
async function handleWork(
  pi: ExtensionAPI,
  s: SessionState,
  cfg: CardsConfig,
  rest: string[],
  ctx: ExtensionCommandContext,
): Promise<void> {
  // Flags may be `--name` or `--name=value`. Positionals cannot start with --.
  const flagValue = (name: string): string | undefined => {
    const eq = rest.find((a) => a.startsWith(`${name}=`));
    if (eq) return eq.slice(name.length + 1);
    const i = rest.indexOf(name);
    if (i === -1) return undefined;
    const next = rest[i + 1];
    return next && !next.startsWith("--") ? next : undefined;
  };
  // Treat bare `--todo` / `--force` / `--keep` / `--yes` as booleans.
  // Also accept `--name=value` forms for --limit / --status.
  const flags = new Set(
    rest.filter((a) => a.startsWith("--")).map((a) => a.split("=")[0]!).filter(Boolean),
  );
  const consumedValues = new Set(
    ["--limit", "--status"]
      .map((n) => {
        const i = rest.indexOf(n);
        return i !== -1 && rest[i + 1] && !rest[i + 1]!.startsWith("--") ? rest[i + 1] : undefined;
      })
      .filter((v): v is string => Boolean(v)),
  );
  const positional = rest.filter((a) => !a.startsWith("--") && !consumedValues.has(a));

  const {
    runWorkById,
    runWorkBatch,
    runResultLine,
    formatBatchSummary,
    idleStatus,
    activeWork,
    beginWork,
    endWork,
  } = await import("./work-register.ts");

  // Progress goes to footer status AND a transient notify so non-footer
  // watchers (and the user staring at a "frozen" TUI) see movement.
  // While a runner is live the registry drives setWidget + footer.
  const { bindWorkUi, idleStatus: setIdle } = await import("./work-register.ts");
  bindWorkUi(ctx);
  setIdle(s);
  let lastNotifyAt = 0;
  // In the TUI the run outlives this handler (see startInBackground), so every
  // ctx.ui touch re-reads the getter and swallows the stale-context throw that
  // follows a session replacement/reload.
  const notify = (msg: string) => {
    if (ctx.hasUI) {
      try {
        // Avoid clobbering the live runner footer during spawn/tooling.
        if (runners.active().length === 0) ctx.ui.setStatus("cards", msg);
        // Throttle toast spam — status bar / widget is the continuous channel.
        const now = Date.now();
        if (now - lastNotifyAt > 5000) {
          lastNotifyAt = now;
          ctx.ui.notify(msg, "info");
        }
      } catch {
        // session replaced/reloaded under a background run
      }
    } else {
      console.error(`cards: ${msg}`);
    }
  };
  const safeNotify = (msg: string, kind: "info" | "warning" | "error") => {
    try {
      notifyOrPrint(ctx, msg, kind);
    } catch {
      /* stale ctx after session replacement */
    }
  };

  // The slash-command path must not wedge pi's input loop: pi awaits command
  // handlers, and text typed meanwhile (incl. /runners) queues until the
  // handler returns. So with a UI the execution runs as a fire-and-forget
  // promise and this handler returns as soon as the run is started. Headless
  // modes (print/json/rpc scripts) keep the blocking behavior — returning
  // early there would end the process before the work does.
  const startInBackground = (label: string, kind: "single" | "batch", run: () => Promise<string>): boolean => {
    if (!beginWork(kind, label)) {
      const cur = activeWork();
      const secs = cur ? Math.round((Date.now() - cur.startedAt) / 1000) : 0;
      safeNotify(
        `cards: work is already running (${cur?.label ?? "?"}, ${secs}s) — /runners to watch, or wait for it to finish`,
        "warning",
      );
      return false;
    }
    void (async () => {
      try {
        const text = await run();
        emit(pi, ctx, text);
      } catch (err) {
        safeNotify(`cards: ${formatError(err)}`, "error");
      } finally {
        endWork();
        try {
          if (ctx.hasUI) ctx.ui.setStatus("cards", idleStatus(s));
        } catch {
          /* stale ctx */
        }
      }
    })();
    safeNotify(`cards: ${label} started — /runners to watch`, "info");
    return true;
  };

  try {
    requireClient(s);

    if (flags.has("--todo")) {
      if (!ctx.hasUI && !flags.has("--yes")) {
        notifyOrPrint(
          ctx,
          "cards: /cards work --todo requires --yes in non-interactive modes (print/json/rpc without a UI)",
          "error",
        );
        return;
      }
      const rawLimit = flagValue("--limit") ?? String(cfg.work?.batchLimit ?? 3);
      const limit = Number(rawLimit);
      if (!Number.isFinite(limit) || limit <= 0) {
        throw new CardsError(
          "validation_failed",
          `invalid --limit "${rawLimit}" (must be a positive number)`,
        );
      }
      const status = flagValue("--status") ?? "todo";
      const board = s.board ?? cfg.board;

      if (ctx.hasUI) {
        notify(`listing up to ${limit} card(s) in "${status}"${board ? ` on ${board}` : ""}…`);
        const client = requireClient(s);
        let candidates: Awaited<ReturnType<typeof client.listCards>> = [];
        try {
          candidates = await client.listCards({ board_id: board, status, limit });
        } catch (err) {
          throw new CardsError(
            "list_failed",
            `could not list "${status}" lane: ${formatError(err)}`,
          );
        }
        if (candidates.length === 0) {
          notifyOrPrint(
            ctx,
            `cards: lane "${status}" is empty${board ? ` on board "${board}"` : ""} — nothing to work. Try /cards board <id> or /cards to inspect.`,
            "warning",
          );
          return;
        }
        const preview = candidates
          .map((c) => `  ${c.id.replace(/^card_/, "").slice(0, 8)}  ${c.title}`)
          .join("\n");
        const ok = await ctx.ui.confirm(
          `work ${status} lane (${candidates.length} visible, limit ${limit})`,
          `Run up to ${limit} card(s) sequentially as ${s.actor}?\n\n${preview}\n\nEach card spawns a subagent (can take minutes). Cancel = no-op.`,
        );
        if (!ok) {
          notifyOrPrint(ctx, "cards: work --todo cancelled", "info");
          return;
        }
      }

      const runTheBatch = async (): Promise<string> => {
        const { ran, stoppedReason } = await runWorkBatch(
          s,
          cfg,
          ctx.cwd,
          { status, limit },
          notify,
        );
        if (ran.length === 0) {
          safeNotify(`cards: ${stoppedReason || "nothing ran"}`, "warning");
        } else if (ran.some((r) => !r.ok)) {
          safeNotify(`cards: batch finished with failures — see summary`, "error");
        } else {
          safeNotify(`cards: batch done (${ran.length} card(s))`, "info");
        }
        return formatBatchSummary(ran, stoppedReason);
      };

      if (ctx.hasUI) {
        const started = startInBackground(`batch (${status}, limit ${limit})`, "batch", runTheBatch);
        if (started && flags.has("--inspect")) {
          await openInspectView(pi, ctx, s);
        }
        return;
      }
      if (!beginWork("batch", `batch (${status}, limit ${limit})`)) {
        const cur = activeWork();
        const secs = cur ? Math.round((Date.now() - cur.startedAt) / 1000) : 0;
        notifyOrPrint(
          ctx,
          `cards: work is already running (${cur?.label ?? "?"}, ${secs}s)`,
          "warning",
        );
        return;
      }
      try {
        notify(`starting batch: up to ${limit} from "${status}"…`);
        emit(pi, ctx, await runTheBatch());
      } finally {
        endWork();
      }
      return;
    }

    const id = positional[0];
    if (!id) {
      throw new CardsError(
        "validation_failed",
        "usage: /cards work <id> [--force] [--keep]   or   /cards work --todo [--limit N] [--status S] [--yes]\n" +
          "  <id>     full card_… id or leading-8 short id\n" +
          "  --todo   drain the lane (default status=todo, limit from work.batchLimit)\n" +
          "  --yes    required for --todo in non-interactive modes\n" +
          "Alias: /work …",
      );
    }

    const runTheCard = async (): Promise<string> => {
      const r = await runWorkById(
        s,
        cfg,
        ctx.cwd,
        id,
        { force: flags.has("--force"), keep: flags.has("--keep") },
        notify,
      );
      safeNotify(`cards: ${runResultLine(r)}`, r.ok ? "info" : "error");
      return `${runResultLine(r)}${r.summary ? `\n${r.summary}` : ""}`;
    };

    if (ctx.hasUI) {
      const started = startInBackground(`work ${id}`, "single", runTheCard);
      if (started && flags.has("--inspect")) {
        await openInspectView(pi, ctx, s);
      }
      return;
    }
    if (!beginWork("single", `work ${id}`)) {
      const cur = activeWork();
      const secs = cur ? Math.round((Date.now() - cur.startedAt) / 1000) : 0;
      notifyOrPrint(
        ctx,
        `cards: work is already running (${cur?.label ?? "?"}, ${secs}s)`,
        "warning",
      );
      return;
    }
    try {
      notify(`starting work on ${id}…`);
      emit(pi, ctx, await runTheCard());
    } finally {
      endWork();
    }
  } finally {
    // Background runs restore idle themselves; here only reset when nothing
    // is running (otherwise we'd stomp the live runner footer at handler exit).
    if (ctx.hasUI && runners.active().length === 0 && !activeWork()) {
      try {
        ctx.ui.setStatus("cards", idleStatus(s));
      } catch {
        /* stale ctx */
      }
    }
  }
}

export function registerCardsCommand(pi: ExtensionAPI, s: SessionState = session): void {
  pi.registerCommand("cards", {
    description:
      "Cards workspace: /cards | board | show <id> | search <q> | use <id> | connect [url] | serve [port] | work <id|--todo> | export",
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

  // Short alias — users type `/work --todo` as often as `/cards work --todo`.
  pi.registerCommand("work", {
    description:
      "Execute cards: /work <id> [--force] [--keep] | /work --todo [--limit N] [--status S] [--yes] [--inspect]  (live runs: /runners)",
    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      const items: AutocompleteItem[] = [
        { value: "--todo", label: "--todo", description: "drain the todo lane" },
        { value: "--force", label: "--force" },
        { value: "--keep", label: "--keep" },
        { value: "--limit", label: "--limit", description: "max cards in a --todo batch" },
        { value: "--yes", label: "--yes", description: "skip confirm in non-interactive modes" },
        { value: "--inspect", label: "--inspect", description: "open the runners view after starting" },
        ...[...s.shortIds.keys()].map((id) => ({
          value: id,
          label: id,
          description: s.titles.get(id) ?? s.shortIds.get(id),
        })),
      ].filter((i) => i.value.startsWith(prefix));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const cfg = loadConfig(ctx.cwd);
      try {
        await handleWork(pi, s, cfg, args.trim().split(/\s+/).filter(Boolean), ctx);
      } catch (err) {
        notifyOrPrint(ctx, `cards: ${formatError(err)}`, "error");
      }
    },
  });
}
