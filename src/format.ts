// Shared compact formatting for cards — used by tools, the /cards command,
// and unit tests.
import { CardsError, type Card } from "./client.ts";
import { shortId } from "./session.ts";

/**
 * Expand a thrown/returned failure into a recovery-oriented one-liner.
 * CardsError keeps code + field + valid_options (philosophy §9);
 * plain Errors keep their message; unknowns stringify.
 */
export function formatError(err: unknown): string {
  if (err instanceof CardsError) {
    const field = err.field ? ` (field: ${err.field})` : "";
    const opts =
      err.validOptions !== undefined ? ` [valid: ${JSON.stringify(err.validOptions)}]` : "";
    return `${err.code}: ${err.message}${field}${opts}`;
  }
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/** One compact row: `<short8> [status] (owner|-) title #tag1 #tag2` */
export function compactRow(card: Card): string {
  const owner = card.owner && card.owner !== "" ? card.owner : "-";
  const tags = (card.tags ?? []).map((t) => `#${t}`).join(" ");
  const base = `${shortId(card.id)} [${card.status}] (${owner}) ${card.title}`;
  return tags ? `${base} ${tags}` : base;
}

/** Header + rows for a list of cards. */
export function cardRows(cards: Card[]): string {
  const lines = [`${cards.length} card(s)`];
  for (const c of cards) lines.push(compactRow(c));
  return lines.join("\n");
}

/** Full card detail for /cards show and cards_get (markdown-ish). */
export function cardDetail(card: Card): string {
  const lines: string[] = [];
  lines.push(`#${shortId(card.id)} ${card.title}`);
  lines.push(
    `status: ${card.status} · owner: ${card.owner || "-"} · type: ${card.type_id} · version: ${card.version}` +
      ((card.tags ?? []).length ? ` · tags: ${(card.tags ?? []).map((t) => `#${t}`).join(" ")}` : ""),
  );
  lines.push(`id: ${card.id}`);
  const fields = card.fields ?? {};
  if (Object.keys(fields).length > 0) {
    lines.push("", "fields:");
    for (const [k, v] of Object.entries(fields)) {
      const val = typeof v === "string" ? v : JSON.stringify(v);
      for (const [i, line] of String(val).split("\n").entries()) {
        lines.push(i === 0 ? `  ${k}: ${line}` : `    ${line}`);
      }
    }
  }
  const links = (card.links ?? []) as Array<{ type_id?: string; target?: string; note?: string }>;
  if (links.length > 0) {
    lines.push("", "links:");
    for (const l of links) {
      lines.push(`  - ${l.type_id ?? "?"} → ${shortId(l.target ?? "")}${l.note ? ` (${l.note})` : ""}`);
    }
  }
  const comments = (card.comments ?? []) as Array<{ author?: string; body?: string; created_at?: string }>;
  if (comments.length > 0) {
    lines.push("", `comments (${comments.length}, last 3):`);
    for (const c of comments.slice(-3)) {
      const body = (c.body ?? "").split("\n")[0];
      lines.push(`  - ${c.author ?? "?"}: ${body}`);
    }
  }
  return lines.join("\n");
}
