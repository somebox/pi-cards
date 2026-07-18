// Cards as discussion context (spec §6.2): /cards use <id> injects a card
// into LLM context with a compact transcript renderer; `#<short-id>`
// autocompletes and expands to a titled mention the model can resolve.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { cardDetail } from "./format.ts";
import { requireClient, session as defaultSession, shortId, type SessionState } from "./session.ts";

/** Fetch a card and inject it into the conversation as a custom message. */
export async function useCard(
  pi: ExtensionAPI,
  s: SessionState,
  id: string,
): Promise<void> {
  const client = requireClient(s);
  const card = await client.getCard(id);
  s.refreshShortIds([card]);
  pi.sendMessage({
    customType: "cards-card",
    content: cardDetail(card),
    display: true,
    details: { id: card.id, short: shortId(card.id), title: card.title, status: card.status },
  });
}

/**
 * Mention expansion (pure): `#<8hex>` → `[#id "title"]` using the short-id
 * cache. Unknown ids pass through untouched. Returns null when nothing
 * changed (so the input event can continue unmodified).
 */
export function expandMentions(text: string, lookup: (short: string) => { id: string; title?: string } | undefined): string | null {
  let changed = false;
  const out = text.replace(/(^|[\s([{])#([0-9a-f]{8})(?=[\s.,;:!?)\]}]|$)/g, (whole, lead: string, short: string) => {
    const hit = lookup(short);
    if (!hit) return whole;
    changed = true;
    const title = hit.title ? ` "${hit.title}"` : "";
    return `${lead}[#${short}${title}]`;
  });
  return changed ? out : null;
}

/** Match a trailing `#partial` mention before the cursor (autocomplete). */
export function matchMentionPrefix(line: string, col: number): { prefix: string; start: number } | null {
  const before = line.slice(0, col);
  const m = before.match(/(?:^|[ \t])#([0-9a-z]*)$/);
  if (!m) return null;
  const partial = m[1] ?? "";
  return { prefix: `#${partial}`, start: col - partial.length - 1 };
}

/** Wire renderers, autocomplete, and the input transform. */
export function registerContext(pi: ExtensionAPI, s: SessionState = defaultSession): void {
  // Compact transcript rendering for injected cards.
  pi.registerMessageRenderer("cards-card", (message, options, theme) => {
    const d = (message.details ?? {}) as { short?: string; title?: string; status?: string };
    const head = theme.fg("accent", theme.bold(`▦ card ${d.short ?? ""}`)) +
      (d.title ? theme.fg("muted", ` ${d.title}`) : "") +
      (d.status ? theme.fg("dim", ` [${d.status}]`) : "");
    if (!options.expanded) return new Text(head, 0, 0);
    const body = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    return new Text(`${head}\n${theme.fg("dim", body)}`, 0, 0);
  });

  // `#<short-id>` expansion before the prompt is sent (input event).
  pi.on("input", async (event) => {
    if (s.shortIds.size === 0) return { action: "continue" as const };
    if (typeof event.text !== "string") return { action: "continue" as const };
    const expanded = expandMentions(event.text, (short) => {
      const id = s.shortIds.get(short);
      return id ? { id, title: s.titles.get(short) } : undefined;
    });
    return expanded ? { action: "transform" as const, text: expanded } : { action: "continue" as const };
  });
}

/** Editor autocomplete for `#…` — registered on session_start (needs ctx). */
export function registerMentionAutocomplete(ctx: ExtensionCommandContext | { ui: { addAutocompleteProvider: ExtensionCommandContext["ui"]["addAutocompleteProvider"] } }, s: SessionState = defaultSession): void {
  ctx.ui.addAutocompleteProvider((current) => ({
    triggerCharacters: ["#"],
    async getSuggestions(lines, line, col, options) {
      const match = matchMentionPrefix(lines[line] ?? "", col);
      if (!match) return current.getSuggestions(lines, line, col, options);
      const partial = match.prefix.slice(1).toLowerCase();
      const items = [...s.shortIds.entries()]
        .filter(([short]) => short.startsWith(partial))
        .slice(0, 20)
        .map(([short, id]) => ({
          value: `#${short}`,
          label: `#${short}`,
          description: s.titles.get(short) ?? id,
        }));
      if (items.length === 0) return current.getSuggestions(lines, line, col, options);
      return { prefix: match.prefix, items };
    },
    applyCompletion(lines, line, col, item, prefix) {
      return current.applyCompletion(lines, line, col, item, prefix);
    },
    shouldTriggerFileCompletion(lines, line, col) {
      return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
    },
  }));
}
