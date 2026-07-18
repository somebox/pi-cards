// Git board persistence (spec §6.6): board state rides in git via the CLI
// exporter — backlog.jsonl is never hand-written. Commit only when the
// export changed something; never push.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export interface SyncDeps {
  /** Workspace dir (holds definitions/; backlog.jsonl is written here). */
  workspaceDir: string;
  /** cards binary (default $CARDS_BIN, else "cards"). */
  bin?: string;
  exec: (cmd: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string; code: number }>;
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

/** Count card records in a state-only export. */
export function countCards(jsonl: string): number {
  return jsonl.split("\n").filter((l) => l.includes('"type":"card"')).length;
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
  const rel = path.relative(root, outFile);
  await deps.exec("git", ["add", rel], root);
  const diff = await deps.exec("git", ["diff", "--cached", "--quiet", "--", rel], root);
  if (diff.code === 0) {
    return { changed: false, committed: false, cards, via, message: `board unchanged (${cards} cards)` };
  }
  const msg = `cards: board sync (${cards} cards)`;
  const commit = await deps.exec("git", ["commit", "-m", msg, "--", rel], root);
  if (commit.code !== 0) {
    return { changed: true, committed: false, cards, via, message: `commit failed: ${commit.stderr.trim()}` };
  }
  return { changed: true, committed: true, cards, via, message: `${msg} — committed` };
}
