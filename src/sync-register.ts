// Sync hooks + shared export runner (spec §6.6/§6.7): /cards export,
// autoExport cadences (shutdown / idle), and worklog-on-turn interim notes.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, type CardsConfig } from "./config.ts";
import { requireClient, type SessionState } from "./session.ts";
import { exportBoard, type ExportResult } from "./sync.ts";
import { defaultExec } from "./work.ts";

/** Run the export for the session's workspace (shared by command/board/hooks). */
export async function runExport(session: SessionState, cfg?: CardsConfig): Promise<ExportResult> {
  return exportBoard({
    workspaceDir: session.workspaceDir,
    exec: defaultExec,
    markdown: cfg?.sync
      ? {
          enabled: cfg.sync.markdown,
          file: cfg.sync.markdownFile,
          command: cfg.sync.markdownCommand,
        }
      : undefined,
  });
}

/** Mark a mutation for autoExport:"idle" bookkeeping. */
export function markDirty(session: SessionState): void {
  session.dirty = true;
}

/** Debounce helper: at most one invocation per `ms` per key. */
export function debounce<A extends unknown[]>(ms: number, fn: (...args: A) => void): (...args: A) => void {
  let last = 0;
  return (...args: A) => {
    const now = Date.now();
    if (now - last < ms) return;
    last = now;
    fn(...args);
  };
}

/** Interim worklog on turn end (opt-in via worklogOnTurn, spec §6.7). */
async function interimWorklog(session: SessionState, cwd: string): Promise<void> {
  if (!session.activeWorkCard || !session.client) return;
  const headRes = await defaultExec("git", ["rev-parse", "HEAD"], cwd);
  if (headRes.code !== 0) return;
  const head = headRes.stdout.trim();
  if (session.lastSeenHead === head) return;
  const prev = session.lastSeenHead;
  session.lastSeenHead = head;
  if (!prev) return; // first sighting: baseline only
  const logRes = await defaultExec("git", ["log", "--oneline", `${prev}..${head}`], cwd);
  const commits = logRes.stdout.trim().split("\n").filter(Boolean).slice(0, 5).join("; ");
  try {
    const client = requireClient(session);
    const card = await client.getCard(session.activeWorkCard);
    await client.appendEntry(
      card.id,
      "work_log",
      {
        author: session.actor,
        commit_hash: head,
        notes: `interim (turn end): ${commits || "working tree unchanged"}`,
        timestamp: new Date().toISOString(),
      },
      card.version,
    );
    session.dirty = true;
  } catch {
    // Interim notes are best-effort; never break a turn for them.
  }
}

/** Register autoExport + worklogOnTurn hooks (called once from the factory). */
export function registerSyncHooks(pi: ExtensionAPI, session: SessionState): void {
  let cfg: CardsConfig = {};
  pi.on("session_start", (_event, ctx) => {
    cfg = loadConfig(ctx.cwd);
    session.lastSeenHead = undefined;
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (cfg.autoExport !== "shutdown" || !session.client) return;
    try {
      const res = await runExport(session, cfg);
      if (ctx.hasUI) ctx.ui.notify(`cards: ${res.message}`, "info");
    } catch (err) {
      if (ctx.hasUI) ctx.ui.notify(`cards: export failed (${(err as Error).message})`, "warning");
    }
  });

  pi.on(
    "agent_settled",
    debounce(2000, async () => {
      if (cfg.autoExport !== "idle" || !session.dirty || !session.client) return;
      session.dirty = false;
      try {
        await runExport(session, cfg);
      } catch {
        // Auto export is best-effort; surface nothing mid-session.
      }
    }),
  );

  pi.on(
    "turn_end",
    debounce(2000, async (_event, ctx) => {
      if (!cfg.worklogOnTurn) return;
      await interimWorklog(session, ctx.cwd);
    }),
  );
}
