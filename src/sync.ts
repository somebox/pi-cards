// Git board persistence (spec §6.6): board state rides in git via the CLI
// exporter — backlog.jsonl is never hand-written. Commit only when the
// export changed something; never push.
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Card } from "./client.ts";
import { renderBoardMarkdown, type MarkdownBoardDef } from "./markdown.ts";

export interface MarkdownSyncOptions {
  /** Default true — render backlog.md alongside backlog.jsonl. */
  enabled?: boolean;
  /** Output filename inside the workspace dir (default "backlog.md"). */
  file?: string;
  /** Override generator: `<command> <workspaceDir> <outFile>` — we run it and commit its output. */
  command?: string;
}

export interface SyncDeps {
  /** Workspace dir (holds definitions/; backlog.jsonl is written here). */
  workspaceDir: string;
  /** cards binary (default $CARDS_BIN, else "cards"). */
  bin?: string;
  exec: (cmd: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string; code: number }>;
  markdown?: MarkdownSyncOptions;
}

export interface ExportResult {
  /** The export produced different content vs the index. */
  changed: boolean;
  /** A commit was created. */
  committed: boolean;
  /** Cards counted in the snapshot. */
  cards: number;
  /** How the export ran: board.sh wrapper or direct CLI. */
  via: "board.sh" | "cli";
  message: string;
}

async function gitRoot(exec: SyncDeps["exec"], cwd: string): Promise<string | null> {
  const res = await exec("git", ["rev-parse", "--show-toplevel"], cwd);
  return res.code === 0 ? res.stdout.trim() : null;
}

/** Parse card records from a state-only snapshot (top-level "type":"card"
 * lines only — card_created/card_deleted EVENT lines also contain the
 * substring and must be excluded). */
export function parseSnapshotCards(jsonl: string): Card[] {
  const cards: Card[] = [];
  for (const line of jsonl.split("\n")) {
    const t = line.trim();
    if (t === "") continue;
    let obj: { type?: string; data?: Card };
    try {
      obj = JSON.parse(t) as { type?: string; data?: Card };
    } catch {
      continue;
    }
    if (obj.type === "card" && obj.data) cards.push(obj.data);
  }
  return cards;
}

/** Count card records in a state-only export. */
export function countCards(jsonl: string): number {
  return parseSnapshotCards(jsonl).length;
}

/**
 * Export board state and commit it (spec §6.6). Steps: export via
 * scripts/board.sh when the repo provides it, else direct CLI export →
 * git add → commit only when the snapshot changed (diff --cached --quiet).
 */
export async function exportBoard(deps: SyncDeps): Promise<ExportResult> {
  const rootRaw = await gitRoot(deps.exec, deps.workspaceDir);
  if (!rootRaw) {
    return { changed: false, committed: false, cards: 0, via: "cli", message: `not a git repo: ${deps.workspaceDir}` };
  }
  // Canonicalize both sides (macOS /var→/private/var symlink) or
  // path.relative crosses the symlink and git rejects the path.
  const root = realpathSync(rootRaw);
  const wsReal = realpathSync(deps.workspaceDir);
  const outFile = path.join(wsReal, "backlog.jsonl");
  const boardSh = path.join(root, "scripts", "board.sh");
  let via: ExportResult["via"] = "cli";
  if (existsSync(boardSh)) {
    via = "board.sh";
    const res = await deps.exec("bash", [boardSh, "export"], root);
    if (res.code !== 0) {
      return { changed: false, committed: false, cards: 0, via, message: `board.sh export failed: ${res.stderr.trim()}` };
    }
  } else {
    const bin = deps.bin ?? process.env.CARDS_BIN ?? "cards";
    const res = await deps.exec(bin, ["export", "--state-only", "--out", outFile, "--workspace", wsReal], root);
    if (res.code !== 0) {
      return { changed: false, committed: false, cards: 0, via, message: `cards export failed: ${res.stderr.trim()}` };
    }
  }

  const cards = existsSync(outFile) ? countCards(readFileSync(outFile, "utf8")) : 0;
  const relFiles = [path.relative(root, outFile)];

  // Markdown companion artifact (default on; disabled or overridden via config).
  const mdOpts = deps.markdown ?? {};
  if (mdOpts.enabled !== false) {
    const mdFile = path.join(wsReal, mdOpts.file ?? "backlog.md");
    if (mdOpts.command) {
      const res = await deps.exec("bash", ["-c", `${mdOpts.command} "$1" "$2"`, "--", wsReal, mdFile], root);
      if (res.code !== 0) {
        return { changed: false, committed: false, cards, via, message: `markdown command failed: ${res.stderr.trim()}` };
      }
    } else {
      writeFileSync(mdFile, renderMarkdownFromFiles(wsReal, outFile));
    }
    relFiles.push(path.relative(root, mdFile));
  }

  await deps.exec("git", ["add", ...relFiles], root);
  const diff = await deps.exec("git", ["diff", "--cached", "--quiet", "--", ...relFiles], root);
  if (diff.code === 0) {
    return { changed: false, committed: false, cards, via, message: `board unchanged (${cards} cards)` };
  }
  const msg = `cards: board sync (${cards} cards)`;
  const commit = await deps.exec("git", ["commit", "-m", msg, "--", ...relFiles], root);
  if (commit.code !== 0) {
    return { changed: true, committed: false, cards, via, message: `commit failed: ${commit.stderr.trim()}` };
  }
  return { changed: true, committed: true, cards, via, message: `${msg} — committed` };
}

/** Render the markdown companion from the workspace files + the exported
 * snapshot (no server needed — the export IS the input). */
export function renderMarkdownFromFiles(wsDir: string, jsonlPath: string): string {
  const wsDef = JSON.parse(readFileSync(path.join(wsDir, "definitions", "workspace.json"), "utf8")) as {
    id?: string;
    name?: string;
  };
  const boardsDir = path.join(wsDir, "definitions", "boards");
  const boards: MarkdownBoardDef[] = existsSync(boardsDir)
    ? readdirSync(boardsDir)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((f) => {
          const b = JSON.parse(readFileSync(path.join(boardsDir, f), "utf8")) as MarkdownBoardDef;
          return { id: b.id, name: b.name, columns: b.columns ?? [] };
        })
    : [];
  const cards: Card[] = parseSnapshotCards(readFileSync(jsonlPath, "utf8"));
  return renderBoardMarkdown({
    workspaceName: wsDef.name ?? wsDef.id ?? "workspace",
    workspaceId: wsDef.id ?? "unknown",
    boards,
    cards,
  });
}
