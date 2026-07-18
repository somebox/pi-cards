// pi-cards — pi extension for the Cards workspace system.
//
// Card 1 (scaffold): registers a stub /cards command so the package loads in
// pi. The CardsClient (HTTP + CLI backends) lands in card 2, the read
// surface in card 3. Design spec: docs/design/pi-extension.md in the cards
// repo.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("cards", {
    description: "View and manage the Cards workspace (scaffold — client lands next)",
    handler: async (_args, ctx) => {
      const msg = "cards: not connected yet (pi-cards scaffold)";
      if (ctx.hasUI) {
        ctx.ui.notify(msg, "info");
      } else {
        console.log(msg);
      }
    },
  });
}
