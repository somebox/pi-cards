// pi-cards — pi extension for the Cards workspace system.
// Wires the read surface (card 3): cards_list/get/search tools, the /cards
// command, and session_start backend resolution. Design spec:
// docs/design/pi-extension.md in the cards repo.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCardsCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { registerContext, registerMentionAutocomplete } from "./context.ts";
import { runners } from "./runner-registry.ts";
import { registerRunnersCommand } from "./runners-cmd.ts";
import { requireClient, resolveSession, session, shortId } from "./session.ts";
import { registerSyncHooks } from "./sync-register.ts";
import { registerReadTools } from "./tools.ts";
import { registerWriteTools } from "./tools-write.ts";
import { registerTypedToolsFromWorkspace } from "./tools-typed.ts";
import { bindWorkUi, idleStatus, registerWorkTool } from "./work-register.ts";

/**
 * Offer to release claims stranded by a dead session (P0.6). Runs detached
 * from session_start; every ctx.ui access is guarded because the session can
 * be replaced while the confirm dialog is up.
 */
async function sweepStaleClaims(ctx: {
  hasUI: boolean;
  ui: {
    confirm: (title: string, message: string) => Promise<boolean>;
    notify: (msg: string, level?: "info" | "warning" | "error") => void;
  };
}): Promise<void> {
  try {
    const client = requireClient(session);
    const { findStaleClaims, releaseStaleClaim } = await import("./work.ts");
    const live = new Set(runners.list().map((r) => r.cardId));
    const stale = await findStaleClaims(client, session.actor, live);
    if (stale.length === 0) return;
    const listing = stale
      .map((c) => `  ${c.id.replace(/^card_/, "").slice(0, 8)}  ${c.title}`)
      .join("\n");
    const ok = await ctx.ui.confirm(
      `cards: ${stale.length} stale claim(s) from a previous session`,
      `These cards are in_progress and owned by ${session.actor}, but no runner is alive — ` +
        `a previous session likely died before close-out. /work refuses them and take-next skips them.\n\n${listing}\n\n` +
        `Release them back to todo (adds an audit comment)? Cancel keeps them claimed.`,
    );
    if (!ok) return;
    let released = 0;
    let statusOnly = 0;
    const incompleteNotes: string[] = [];
    for (const card of stale) {
      try {
        const r = await releaseStaleClaim(client, card, session, session.workspaceDir);
        released += 1;
        if (r.statusOnly) {
          statusOnly += 1;
          if (r.note) incompleteNotes.push(`${shortId(card.id)}: ${r.note}`);
        }
      } catch {
        // keep going; report the shortfall below
      }
    }
    const base =
      released === stale.length
        ? `cards: released ${released} stale claim(s) to todo`
        : `cards: released ${released}/${stale.length} stale claim(s) — rerun /cards board to inspect the rest`;
    const note =
      statusOnly > 0
        ? `${base} (${statusOnly} recovery INCOMPLETE — owner still set; take-next will skip until /cards connect to HTTP)${incompleteNotes.length > 0 ? `\n  - ${incompleteNotes.join("\n  - ")}` : ""}`
        : base;
    ctx.ui.notify(note, released === stale.length && statusOnly === 0 ? "info" : "warning");
  } catch {
    // Sweep is best-effort: a dead ctx (session replaced) or an offline
    // backend must never break session start.
  }
}
export default function (pi: ExtensionAPI) {
  registerReadTools(pi, session);
  registerWriteTools(pi, session);
  registerWorkTool(pi, session);
  registerCardsCommand(pi, session);
  registerRunnersCommand(pi);
  registerContext(pi, session);
  registerSyncHooks(pi, session);

  pi.on("session_start", async (_event, ctx) => {
    try {
      const cfg = loadConfig(ctx.cwd);
      await resolveSession(session, ctx.cwd, cfg);
      // CLI-first: when an explicit HTTP URL was set but the server is
      // unreachable, resolveSession falls back to CLI (never fails the
      // session). Surface an info notification — not a warning — with a
      // `/cards serve` hint so the user knows how to start the server if
      // they want the web UI, without treating the fallback as an error.
      if (ctx.hasUI && session.fallbackReason) {
        const fr = session.fallbackReason;
        ctx.ui.notify(
          `cards: HTTP backend at ${fr.url} not reachable (${fr.reason}) — using CLI. To view the board in a browser: /cards serve [port]`,
          "info",
        );
      }
      // Probe the CLI `release` verb (cards 945fc20+) once per session, so
      // the stale-claim sweep can use it when supported. The probe only
      // runs in CLI mode (HTTP /release works regardless of binary ver);
      // it is fire-and-forget so session start is never blocked.
      if (session.mode === "cli" && session.workspaceDir) {
        const { probeReleaseVerb } = await import("./cli-capability.ts");
        void probeReleaseVerb(session.workspaceDir)
          .then((r) => {
            session.releaseVerb = r;
          })
          .catch(() => {
            session.releaseVerb = "unsupported";
          });
      }
      // Best-effort short-id cache warm + typed per-type tools.
      try {
        const client = requireClient(session);
        const cards = await client.listCards({ board_id: session.board, limit: 200 });
        session.refreshShortIds(cards);
        await registerTypedToolsFromWorkspace(pi, session, client);
      } catch {
        // Cache stays empty; typed tools skipped (generic tools remain).
      }
      if (ctx.hasUI) {
        bindWorkUi(ctx);
        ctx.ui.setStatus("cards", idleStatus(session));
        registerMentionAutocomplete(ctx, session);
        // Stale-claim sweep: fire-and-forget so session start never blocks on
        // a dialog; the confirm inside is the user-visible gate.
        void sweepStaleClaims(ctx);
      }
    } catch (err) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `cards: backend resolution failed (${(err as Error).message}) — /cards connect to retry`,
          "warning",
        );
      }
    }
  });
}
