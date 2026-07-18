// Styled card-detail rendering for the interactive board: sectioned,
// colored, and wrapped to width (the detail scrolls by lines).
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Card } from "./client.ts";
import { ago, type Palette } from "./board-view.ts";
import { shortId } from "./session.ts";

interface WorkLogEntry {
  author?: string;
  commit_hash?: string;
  notes?: string;
  timestamp?: string;
}

interface CommentItem {
  author?: string;
  body?: string;
  created_at?: string;
}

interface LinkItem {
  type_id?: string;
  target?: string;
  note?: string;
}

function ageOf(iso: unknown): string {
  if (typeof iso !== "string" || iso === "") return "";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "" : ago(t);
}

function pushWrapped(lines: string[], text: string, width: number, prefix = ""): void {
  for (const raw of text.split("\n")) {
    if (raw === "") {
      lines.push("");
      continue;
    }
    const wrapped = wrapTextWithAnsi(raw, Math.max(10, width - prefix.length));
    for (const [i, line] of wrapped.entries()) {
      lines.push(i === 0 ? `${prefix}${line}` : `${" ".repeat(prefix.length)}${line}`);
    }
  }
}

/** Build the styled detail lines for a card (ANSI via palette). */
export function cardDetailStyled(card: Card, width: number, selfActor: string, p: Palette): string[] {
  const w = Math.max(24, width);
  const lines: string[] = [];

  // Title + meta.
  lines.push(p.accent(p.bold(`#${shortId(card.id)} ${card.title}`)));
  const owner = card.owner ?? "";
  const ownerS = owner === "" ? p.dim("·") : owner === selfActor ? p.green(owner) : owner;
  const tags = (card.tags ?? []).map((t) => `#${t}`).join(" ");
  lines.push(
    [
      p.accent(card.status),
      ownerS,
      p.dim(card.type_id),
      p.dim(`v${card.version}`),
      ...(tags ? [p.muted(tags)] : []),
    ].join(p.dim(" · ")),
  );
  lines.push(p.dim(card.id));

  const fields = card.fields ?? {};
  const desc = fields.description;
  if (typeof desc === "string" && desc.trim() !== "") {
    lines.push("", p.muted("description"));
    pushWrapped(lines, desc, w, "  ");
  }

  // Remaining scalar fields (description and work_log get their own sections).
  const scalars = Object.entries(fields).filter(
    ([k, v]) => k !== "description" && k !== "work_log" && typeof v !== "object",
  );
  if (scalars.length > 0) {
    lines.push("", p.muted("fields"));
    for (const [k, v] of scalars) {
      lines.push(truncateToWidth(`  ${p.dim(`${k}:`)} ${String(v)}`, w));
    }
  }

  // Work log entries.
  const worklog = Array.isArray(fields.work_log) ? (fields.work_log as WorkLogEntry[]) : [];
  if (worklog.length > 0) {
    lines.push("", p.muted(`work_log (${worklog.length})`));
    for (const e of worklog) {
      const head = `  ${e.author ?? "?"} · ${e.commit_hash ?? "-"}${ageOf(e.timestamp) ? ` · ${ageOf(e.timestamp)}` : ""}`;
      lines.push(p.accent(head));
      if (e.notes) pushWrapped(lines, e.notes, w, "    ");
    }
  }

  // Links.
  const links = (card.links ?? []) as LinkItem[];
  if (links.length > 0) {
    lines.push("", p.muted(`links (${links.length})`));
    for (const l of links) {
      lines.push(
        truncateToWidth(
          `  ${p.dim(l.type_id ?? "?")} → ${p.accent(shortId(l.target ?? ""))}${l.note ? p.dim(` (${l.note})`) : ""}`,
          w,
        ),
      );
    }
  }

  // Comments.
  const comments = (card.comments ?? []) as CommentItem[];
  if (comments.length > 0) {
    lines.push("", p.muted(`comments (${comments.length})`));
    for (const c of comments) {
      const head = `  ${c.author ?? "?"}${ageOf(c.created_at) ? ` · ${ageOf(c.created_at)}` : ""}`;
      lines.push(p.accent(head));
      if (c.body) pushWrapped(lines, c.body, w, "    ");
    }
  }

  return lines;
}
