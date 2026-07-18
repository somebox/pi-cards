// pi-cards — pi extension for the Cards workspace system.
// Wires the read surface (card 3): cards_list/get/search tools, the /cards
// command, and session_start backend resolution. Design spec:
// docs/design/pi-extension.md in the cards repo.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCardsCommand } from "./command.ts";
import { loadConfig } from "./config.ts";
import { registerContext, registerMentionAutocomplete } from "./context.ts";
import { requireClient, resolveSession, session } from "./session.ts";
import { registerSyncHooks } from "./sync-register.ts";
import { registerReadTools } from "./tools.ts";
import { registerWriteTools } from "./tools-write.ts";
import { registerWorkTool } from "./work-register.ts";

export default function (pi: ExtensionAPI) {
  registerReadTools(pi, session);
  registerWriteTools(pi, session);
  registerWorkTool(pi, session);
  registerCardsCommand(pi, session);
  registerContext(pi, session);
  registerSyncHooks(pi, session);

  pi.on("session_start", async (_event, ctx) => {
    try {
      const cfg = loadConfig(ctx.cwd);
      await resolveSession(session, ctx.cwd, cfg);
      // Best-effort short-id cache warm; failures are non-fatal.
      try {
        const cards = await requireClient(session).listCards({
          board_id: session.board,
          limit: 200,
        });
        session.refreshShortIds(cards);
      } catch {
        // Cache stays empty; completions degrade gracefully.
      }
      if (ctx.hasUI) {
        ctx.ui.setStatus(
          "cards",
          session.mode === "http" ? `cards · ${session.url}` : `cards · cli · ${session.workspaceDir}`,
        );
        registerMentionAutocomplete(ctx, session);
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

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.setStatus("cards", undefined);
  });
}
