// Card execution (spec §6.5): preflight → claim → prompt → subagent →
// close-out (worklog, comment, transition). Pure decisions are exported for
// unit tests; runCard takes all side effects via injected deps.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Card, CardsClient } from "./client.ts";
import { CardsError } from "./client.ts";
import type { CardsConfig } from "./config.ts";
import { formatError } from "./format.ts";
import { shortId, type SessionState } from "./session.ts";
import { runners } from "./runner-registry.ts";
import { formatDuration, type SpawnProgress } from "./runner-types.ts";
import { mintRunId } from "./run-log.ts";
import { RunPublisher } from "./run-publisher.ts";
import { spawnSubagent, type SubagentOptions, type SubagentResult } from "./subagent.ts";

const execFileP = promisify(execFile);

/** Injected side effects — unit tests substitute fakes. */
export interface WorkDeps {
  session: SessionState;
  client: CardsClient;
  cfg: CardsConfig;
  /** Working directory for the subagent + git ops (usually ctx.cwd). */
  cwd: string;
  /** Board columns in order (last = terminal). */
  columns: string[];
  /** Board transition map. */
  transitions: Record<string, string[]>;
  /** Type ids that declare a work_log repeating field (per-type, not board-wide). */
  workLogTypes: ReadonlySet<string>;
  /** Injected spawner (real = spawnSubagent; tests substitute fakes). */
  spawn: (opts: SubagentOptions) => Promise<SubagentResult>;
  exec: (cmd: string, args: string[], cwd: string) => Promise<{ stdout: string; code: number }>;
  onUpdate?: (msg: string) => void;
  now?: () => Date;
}

export interface RunOptions {
  force?: boolean;
  keep?: boolean;
  /** Parent tool/session cancellation. */
  signal?: AbortSignal;
  /** Card was already claimed by the caller (batch take-next). */
  preclaimed?: boolean;
  /** 1-based index inside a --todo batch (for status UI). */
  batchIndex?: number;
  batchTotal?: number;
}

/**
 * Map raw subagent progress onto the coarse board-published run phases
 * (planning → editing → testing → summarizing). Monotonic by rank so the
 * thinking↔tool ping-pong of an agent loop doesn't oscillate the trail;
 * "testing" is a best-effort heuristic on the tool line. Pure, for tests.
 */
const RUN_PHASE_RANK: Record<string, number> = {
  planning: 0,
  editing: 1,
  testing: 2,
  summarizing: 3,
};

export function coarseRunPhase(
  p: Pick<SpawnProgress, "phase" | "toolName"> & { toolText?: string },
  prev: string | null,
): string | null {
  let candidate: string | null = null;
  if (p.phase === "responding") candidate = "summarizing";
  else if (p.phase === "tool") {
    candidate = /\b(go test|npm (?:run )?test|pytest|cargo test|node --test|vitest|jest)\b/.test(
      p.toolText ?? "",
    )
      ? "testing"
      : "editing";
  } else if (p.phase === "thinking" || p.phase === "spawning") candidate = "planning";
  if (candidate === null) return null;
  const prevRank = prev ? (RUN_PHASE_RANK[prev] ?? -1) : -1;
  return RUN_PHASE_RANK[candidate]! > prevRank ? candidate : null;
}

export interface RunResult {
  ok: boolean;
  stage: "preflight" | "claim" | "spawn" | "closeout" | "done";
  cardId: string;
  /** Card title when known — for richer failure / progress lines. */
  title?: string;
  transition?: string;
  workLogAppended: boolean;
  commentPosted: boolean;
  released: boolean;
  error?: string;
  summary?: string;
}

// ---------- pure decisions ----------

/** Preflight refusal reason, or null when the run may proceed. */
export function preflight(
  card: Card,
  actor: string,
  opts: { force?: boolean; terminalStatus?: string },
): string | null {
  const owner = card.owner ?? "";
  if (owner !== "" && owner !== actor && !opts.force) {
    return `owned by ${owner} (use force to take over)`;
  }
  if (opts.terminalStatus && card.status === opts.terminalStatus && !opts.force) {
    return `already ${opts.terminalStatus} (use force to re-run)`;
  }
  return null;
}

/** Acceptance-section marker for autoDone eligibility. */
export function hasAcceptanceCriteria(description: unknown): boolean {
  return typeof description === "string" && /^acceptance:/im.test(description);
}

export interface CloseoutDecision {
  kind: "success" | "failure";
  transition?: string;
  release: boolean;
}

/** What close-out should do (spec §6.5 step 5 + autoDone rule). */
export function closeoutDecision(
  ok: boolean,
  card: Card,
  transitions: Record<string, string[]>,
  cfg: CardsConfig,
  opts: { keep?: boolean } = {},
): CloseoutDecision {
  if (!ok) {
    return { kind: "failure", release: !opts.keep };
  }
  const targets = transitions[card.status] ?? [];
  const desc = (card.fields ?? {}).description;
  if (cfg.work?.autoDone && hasAcceptanceCriteria(desc) && targets.includes("done")) {
    return { kind: "success", transition: "done", release: false };
  }
  if (targets.includes("review")) {
    return { kind: "success", transition: "review", release: false };
  }
  return { kind: "success", release: false };
}

/** Assemble the subagent prompt (card-focused; repo conventions come free). */
export function buildPrompt(card: Card, linkTitles: Map<string, string>): string {
  const fields = card.fields ?? {};
  const parts: string[] = [
    `Complete this work card in the current repository.`,
    ``,
    `Card ${shortId(card.id)} (${card.type_id}): ${card.title}`,
  ];
  if (typeof fields.description === "string" && fields.description.trim() !== "") {
    parts.push(``, `Description:`, fields.description.trim());
  }
  const links = (card.links ?? []) as Array<{ type_id?: string; target?: string }>;
  if (links.length > 0) {
    parts.push(``, `Links:`);
    for (const l of links.slice(0, 6)) {
      const title = l.target ? linkTitles.get(l.target) : undefined;
      parts.push(`- ${l.type_id ?? "?"} → ${title ?? (l.target ? shortId(l.target) : "?")}`);
    }
  }
  const comments = (card.comments ?? []) as Array<{ author?: string; body?: string }>;
  if (comments.length > 0) {
    parts.push(``, `Recent comments:`);
    for (const c of comments.slice(-4)) parts.push(`- ${c.author ?? "?"}: ${(c.body ?? "").split("\n")[0]}`);
  }
  parts.push(
    ``,
    `Constraints: do the repo work only. Do NOT modify the card itself — no comments, work_log entries, links, claims, or status changes; the orchestrator owns all card bookkeeping. Never invent timestamps or commit hashes.`,
    `When done, reply with a short summary: what changed, how it was verified, and anything left for review.`,
  );
  return parts.join("\n");
}

// ---------- orchestration ----------

async function gitHead(exec: WorkDeps["exec"], cwd: string): Promise<string | null> {
  const res = await exec("git", ["rev-parse", "HEAD"], cwd);
  return res.code === 0 ? res.stdout.trim() : null;
}

async function gitDiffStat(exec: WorkDeps["exec"], cwd: string, since: string): Promise<string> {
  const res = await exec("git", ["diff", "--stat", since], cwd);
  return res.code === 0 ? res.stdout.trim() : "";
}

function cardLabel(card: { id: string; title?: string }): string {
  const title = card.title?.trim();
  return title ? `${shortId(card.id)} "${title}"` : shortId(card.id);
}

/** Execute one card end-to-end (spec §6.5). */
export async function runCard(deps: WorkDeps, id: string, opts: RunOptions = {}): Promise<RunResult> {
  const { client, session } = deps;
  const now = deps.now ?? (() => new Date());
  const terminal = deps.columns[deps.columns.length - 1];
  const out: RunResult = {
    ok: false,
    stage: "preflight",
    cardId: id,
    workLogAppended: false,
    commentPosted: false,
    released: false,
  };
  let runId: string | undefined;
  let runnerFinished = false;
  let claimedCardId: string | undefined;
  let releaseOnCloseoutError = false;
  // Board-published run trail (P1): minted at claim, single writer for the
  // run's work_log entries + terminal comment. Progress-write failures are
  // collected, never thrown into the run.
  let publisher: RunPublisher | null = null;
  const publishErrors: string[] = [];
  let bestHead = "unknown";
  const finishRunner = (result: {
    ok: boolean;
    error?: string;
    summary?: string;
    cancelled?: boolean;
  }): void => {
    if (!runId || runnerFinished) return;
    runnerFinished = true;
    runners.finish(runId, result);
  };

  try {
    deps.onUpdate?.(`loading ${shortId(id)}…`);
    const card = await client.getCard(id);
    out.cardId = card.id;
    out.title = card.title;
    const refusal = preflight(card, session.actor, { force: opts.force, terminalStatus: terminal });
    if (refusal) {
      out.error = refusal;
      deps.onUpdate?.(`skipped ${cardLabel(card)}: ${refusal}`);
      return out;
    }

    const headAtClaim = await gitHead(deps.exec, deps.cwd);

    // Claim (+ in_progress when the board declares that transition).
    let current = card;
    if (!opts.preclaimed) {
      out.stage = "claim";
      deps.onUpdate?.(
        `claiming ${cardLabel(card)}${opts.batchIndex != null ? ` (${opts.batchIndex}/${opts.batchTotal})` : ""}…`,
      );
      const inProgress = (deps.transitions[card.status] ?? []).includes("in_progress")
        ? "in_progress"
        : undefined;
      current = await client.claim(card.id, card.version, inProgress);
      session.activeWorkCard = current.id;
      session.dirty = true;
    } else {
      session.activeWorkCard = current.id;
      session.dirty = true;
    }
    claimedCardId = current.id;
    bestHead = headAtClaim ?? "unknown";

    // Run trail starts at claim — visible to any board client before the
    // subagent even spawns.
    const boardRunId = mintRunId();
    publisher = new RunPublisher({
      client,
      cardId: current.id,
      runId: boardRunId,
      actor: session.actor,
      hasWorkLog: deps.workLogTypes.has(current.type_id),
      commitHash: () => bestHead,
      dateNow: now,
      floorMs: deps.cfg.work?.publishFloorMs,
      onError: (err) => {
        publishErrors.push(formatError(err));
        deps.onUpdate?.(`progress publish failed (run continues): ${formatError(err)}`);
      },
    });
    publisher.start(
      opts.batchIndex != null
        ? `claimed by ${session.actor}, batch ${opts.batchIndex}/${opts.batchTotal}`
        : `claimed by ${session.actor}`,
    );

    // One-hop link titles (best effort).
    const linkTitles = new Map<string, string>();
    for (const l of (current.links ?? []) as Array<{ target?: string }>) {
      if (!l.target) continue;
      try {
        linkTitles.set(l.target, (await client.getCard(l.target)).title);
      } catch {
        // Missing targets render as short ids.
      }
    }

    out.stage = "spawn";
    const timeoutMs = deps.cfg.work?.timeoutMs ?? 0;
    const timeoutHint =
      timeoutMs > 0 ? `; timeout ${Math.round(timeoutMs / 60000)}m` : "";
    deps.onUpdate?.(`spawning subagent for ${cardLabel(current)}${timeoutHint}…`);
    const started = Date.now();

    // Register before spawn so /runners + widget show the card immediately.
    const activeRunId = runners.start({
      cardId: current.id,
      title: current.title,
      runId: boardRunId,
      batchIndex: opts.batchIndex,
      batchTotal: opts.batchTotal,
      controllable: false,
      control: {
        cancel: () => {
          /* replaced once handle arrives */
        },
      },
    });
    runId = activeRunId;
    runners.setStage(activeRunId, "spawn", "spawning", `spawning subagent${timeoutHint}`);

    let cancelled = false;
    let publishedCoarsePhase: string | null = null;
    let result: SubagentResult;
    try {
      result = await deps.spawn({
        prompt: buildPrompt(current, linkTitles),
        cwd: deps.cwd,
        signal: opts.signal,
        timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
        onHandle: (h) => {
          runners.bind(activeRunId, {
            pid: h.pid,
            controllable: h.rpc,
            control: {
              cancel: () => {
                cancelled = true;
                h.cancel();
              },
              pause: () => h.pause(),
              resume: () => h.resume(),
              steer: (msg) => h.steer(msg),
            },
          });
          runners.setStage(
            activeRunId,
            "spawn",
            "thinking",
            h.rpc ? "rpc child ready" : "print-json child",
          );
        },
        onUpdate: (p) => {
          runners.applyProgress(activeRunId, p);
          const next = coarseRunPhase(
            { phase: p.phase, toolName: p.toolName, toolText: p.event?.text ?? p.toolName },
            publishedCoarsePhase,
          );
          if (next) {
            publishedCoarsePhase = next;
            publisher?.phase(next);
          }
          if (!deps.onUpdate) return;
          const dur = formatDuration(Date.now() - started);
          const tool = p.toolName ? ` · ${p.toolName}` : "";
          const last = p.lastText ? ` — ${p.lastText.split("\n")[0]!.slice(0, 48)}` : "";
          const phase = p.phase ?? "working";
          deps.onUpdate(
            `working ${cardLabel(current)}… ${phase} · ${p.lines}ev · t${p.turnCount ?? 0} · ${dur}${tool}${last}`,
          );
        },
      });
    } catch (err) {
      releaseOnCloseoutError = !opts.keep;
      throw err;
    }
    const ok = result.exitCode === 0 && !result.aborted && result.error === undefined;
    out.summary = (result.text || result.error || "").slice(0, 800);
    if (!ok) {
      if (result.aborted && /timeout/i.test(result.error ?? "")) {
        out.error = result.error;
      } else if (result.aborted) {
        out.error = result.error ?? "subagent aborted";
      } else {
        out.error = result.error ?? "subagent failed";
      }
    }

    out.stage = "closeout";
    deps.onUpdate?.(ok ? `closing out ${cardLabel(current)}…` : `recording failure for ${cardLabel(current)}…`);
    runners.setStage(
      activeRunId,
      "closeout",
      "closeout",
      ok ? "subagent done · closing out card" : "subagent failed · recording closeout",
    );
    const decision = closeoutDecision(ok, current, deps.transitions, deps.cfg, opts);
    releaseOnCloseoutError = decision.release;

    // Close-out publishing is the publisher's job — the single writer for
    // the run's work_log trail and terminal comment (marker first line).
    bestHead = (await gitHead(deps.exec, deps.cwd)) ?? bestHead;
    const diffstat = headAtClaim ? await gitDiffStat(deps.exec, deps.cwd, headAtClaim) : "";
    const body =
      decision.kind === "success"
        ? `completed by ${session.actor} (subagent run)${diffstat ? `\n\n${diffstat}` : ""}${out.summary ? `\n\n${out.summary}` : ""}`
        : `failed: ${result.error ?? "subagent error"}${out.summary ? `\n\n${out.summary}` : ""}`;
    const markerDetail =
      decision.kind === "success"
        ? decision.transition
          ? `→ ${decision.transition}`
          : "completed"
        : (result.error ?? "subagent error").split("\n")[0]!.slice(0, 120);
    const published = await publisher.finish(ok ? "done" : "failed", markerDetail, body);
    out.workLogAppended = deps.workLogTypes.has(current.type_id) && published.entryOk;
    out.commentPosted = published.commentOk;
    if (publishErrors.length > 0) {
      const detail = publishErrors.join("; ");
      out.error = out.error ? `${out.error}; publish: ${detail}` : `publish: ${detail}`;
    }

    // Transition (fresh version — the publisher's writes bumped it).
    if (decision.transition) {
      const latest = await client.getCard(current.id);
      await client.updateCard(current.id, { status: decision.transition }, latest.version);
      out.transition = decision.transition;
    }

    // Release on failure unless --keep.
    if (decision.release) {
      const latest = await client.getCard(current.id);
      try {
        await client.release(current.id, latest.version);
        out.released = true;
        releaseOnCloseoutError = false;
      } catch (err) {
        const detail = formatError(err);
        out.error = out.error
          ? `${out.error}; release: ${detail}`
          : `release: ${detail || "unsupported on this backend"} — claim kept`;
      }
    }

    out.ok = ok;
    out.stage = "done";
    if (out.released || ok) session.activeWorkCard = undefined;
    session.dirty = true;
    finishRunner({
      ok: out.ok,
      error: out.error ?? result.error,
      summary: out.summary,
      cancelled: cancelled || (Boolean(result.aborted) && !result.error?.includes("timed out")),
    });
    return out;
  } catch (err) {
    // Surface backend/spawn crashes as RunResult errors so callers never hang
    // waiting on an uncaught throw with no status restore.
    const stageError = formatError(err);
    out.error = out.error ? `${out.error}; closeout: ${stageError}` : stageError;
    // Best-effort terminal marker so the board never shows a run that just
    // stops mid-trail (publisher may be null if we crashed before claim).
    void publisher
      ?.finish(
        "failed",
        stageError.split("\n")[0]!.slice(0, 120),
        `failed: ${stageError.split("\n")[0]!.slice(0, 240)}`,
      )
      .catch(() => {});
    if (releaseOnCloseoutError && claimedCardId && !out.released) {
      try {
        const latest = await client.getCard(claimedCardId);
        await client.release(claimedCardId, latest.version);
        out.released = true;
        session.activeWorkCard = undefined;
      } catch (releaseErr) {
        out.error = `${out.error}; release: ${formatError(releaseErr)}`;
      }
    }
    finishRunner({ ok: false, error: out.error, summary: out.summary });
    return out;
  }
}

/** Batch: drain a lane sequentially (spec §6.5). */
export async function runBatch(
  deps: WorkDeps,
  opts: { status?: string; type_id?: string; limit: number },
): Promise<{ ran: RunResult[]; stoppedReason: string }> {
  const { client, session } = deps;
  const status = opts.status ?? "todo";
  const board = session.board;
  const ran: RunResult[] = [];
  let stoppedReason = "";

  if (opts.limit <= 0) {
    return { ran, stoppedReason: `invalid batch limit ${opts.limit} (must be ≥ 1)` };
  }

  deps.onUpdate?.(
    `batch: taking up to ${opts.limit} from ${status}${board ? ` on ${board}` : ""} as ${session.actor}…`,
  );
  for (let i = 0; i < opts.limit; i++) {
    deps.onUpdate?.(`take-next ${i + 1}/${opts.limit} from ${status}…`);
    // {card:null} is a definitive result under cards c3d8546 — either the
    // lane is empty OR no type/from-status can legally reach the target
    // (see service.go:1500-1530). Re-issuing was a race-vs-empty guess
    // that the new strict transition filter breaks; one call is enough.
    let next: Card | null;
    try {
      next = await client.takeNext({
        assign_to: session.actor,
        status,
        type_id: opts.type_id,
        board_id: board,
      });
    } catch (err) {
      stoppedReason = `take-next failed: ${formatError(err)}`;
      break;
    }
    if (next === null) {
      stoppedReason =
        ran.length === 0
          ? `lane "${status}" is empty${board ? ` on board "${board}"` : ""} — nothing to claim`
          : `lane "${status}" empty after ${ran.length} card(s)`;
      break;
    }
    deps.onUpdate?.(`claimed ${cardLabel(next)} (${i + 1}/${opts.limit})`);
    const result = await runCard(deps, next.id, {
      preclaimed: true,
      batchIndex: i + 1,
      batchTotal: opts.limit,
    });
    ran.push(result);
    if (!result.ok) {
      stoppedReason = `stopped: ${shortId(next.id)} failed (${result.error ?? "error"})`;
      break;
    }
    if (i === opts.limit - 1) stoppedReason = `batch limit ${opts.limit} reached`;
  }

  // Handoff comment on the next unstarted card (one per batch, §6.7).
  if (stoppedReason !== "" && !stoppedReason.startsWith("lane") && !stoppedReason.startsWith("take-next") && !stoppedReason.startsWith("invalid")) {
    try {
      const remaining = (await client.listCards({ status, board_id: board })).filter(
        (c) => !c.owner,
      );
      if (remaining.length > 0) {
        await client.addComment(
          remaining[0].id,
          `not started in this batch (${stoppedReason}); ${ran.length} card(s) completed by ${session.actor}`,
        );
      }
    } catch {
      // Handoff is best-effort; don't mask the original stop reason.
    }
  }
  return { ran, stoppedReason };
}

/** Default exec implementation (node execFile; used for git ops). */
export async function defaultExec(cmd: string, args: string[], cwd: string) {
  try {
    const { stdout, stderr } = await execFileP(cmd, args, { cwd, encoding: "utf8" });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | null };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: e.code ?? 1 };
  }
}

/** Build WorkDeps from a live session + workspace introspection. */
export function workDeps(
  session: SessionState,
  client: CardsClient,
  cfg: CardsConfig,
  cwd: string,
  introspection: {
    columns: string[];
    transitions: Record<string, string[]>;
    workLogTypes: ReadonlySet<string>;
  },
  onUpdate?: (msg: string) => void,
): WorkDeps {
  return {
    session,
    client,
    cfg,
    cwd,
    columns: introspection.columns,
    transitions: introspection.transitions,
    workLogTypes: introspection.workLogTypes,
    spawn: spawnSubagent,
    exec: defaultExec,
    onUpdate,
  };
}

/** True when a card-type schema declares a repeating work_log field. */
export function typeHasWorkLog(typeDef: { fields?: Array<{ id?: string; type?: string }> } | undefined): boolean {
  return (typeDef?.fields ?? []).some((f) => f.id === "work_log" && f.type === "repeating");
}

/** Derive board introspection for the current board from client.workspace(). */
export async function boardIntrospection(
  client: CardsClient,
  session: SessionState,
  cfg: CardsConfig,
): Promise<{ columns: string[]; transitions: Record<string, string[]>; workLogTypes: ReadonlySet<string> }> {
  const ws = await client.workspace();
  const boards = (ws.boards ?? {}) as Record<
    string,
    { columns?: string[]; transitions?: Record<string, string[]> }
  >;
  const boardId = session.board ?? cfg.board ?? Object.keys(boards)[0];
  const board = boards[boardId] ?? { columns: [], transitions: {} };
  // Per-type work_log: only types that declare the field (not board-wide some()).
  const types = (ws.card_types ?? {}) as Record<
    string,
    { fields?: Array<{ id?: string; type?: string }> }
  >;
  const workLogTypes = new Set<string>();
  for (const [id, def] of Object.entries(types)) {
    if (typeHasWorkLog(def)) workLogTypes.add(id);
  }
  return {
    columns: board.columns ?? [],
    transitions: board.transitions ?? {},
    workLogTypes,
  };
}

/**
 * Stale-claim sweep (P0.6): cards this actor left claimed by a session that
 * died mid-run (pi killed → close-out never ran). They sit in_progress and
 * owned, so /work refuses them and take-next skips them — silently wedging
 * the lane until someone notices. Detection is pure; release is explicit.
 */
export async function findStaleClaims(
  client: CardsClient,
  actor: string,
  liveCardIds: ReadonlySet<string>,
): Promise<Card[]> {
  const claimed = await client.listCards({ status: "in_progress", owner: actor, limit: 50 });
  return claimed.filter((c) => !liveCardIds.has(c.id));
}

export type StaleReleaseResult = {
  /** True when ownership was cleared via HTTP release. */
  clearedOwner: boolean;
  /** True when only status was patched (CLI fallback — owner may remain set). */
  statusOnly: boolean;
  /** Human-readable reason for the UI when recovery is incomplete. */
  note?: string;
};
/**
 * Release one stale claim back to todo, leaving an audit comment.
 * HTTP: POST /release (clears owner + status). CLI has no release verb and
 * `patch --owner ""` is a no-op — fall back to status→todo so the
/**
 * Release one stale claim back to todo, leaving an audit comment.
 * HTTP: POST /release (clears owner + status). CLI: with the cards
 * `release` verb (945fc20+) we shell out directly with the same args;
 * on an older CLI binary we fall back to status→todo so the in_progress
 * lane / WIP is unwedged; ownership may remain until an HTTP release is
 * available. The CLI probe (`probeReleaseVerb`) is bypassed when
 * `session.releaseVerb` is already cached.
 */
export async function releaseStaleClaim(
  client: CardsClient,
  card: Card,
  session?: SessionState,
  workspaceDir?: string,
): Promise<StaleReleaseResult> {
  await client.addComment(
    card.id,
    "Released stale claim: previous session ended before close-out (no live runner).",
  );
  const latest = await client.getCard(card.id);
  // HTTP path: the contract already supports release; no probe needed.
  if (client.mode === "http") {
    try {
      await client.release(latest.id, latest.version, "todo");
      return { clearedOwner: true, statusOnly: false };
    } catch (err) {
      // HTTP release failure isn't recoverable via a status patch; surface
      // the error to the caller. The original cards response said take-next
      // only selects Unowned:true, so the card stays unavailable either way.
      throw err;
    }
  }
  // CLI path: gate on the cached probe. If the binary supports `release`,
  // shell out directly with the same args; otherwise keep the status-only
  // fallback (the in_progress lane is unwedged; ownership remains set).
  if (session?.releaseVerb === "supported") {
    const { execReleaseViaCli } = await import("./cli-capability.ts");
    const ok = await execReleaseViaCli(workspaceDir ?? "", latest.id, latest.version, "todo");
    if (ok) return { clearedOwner: true, statusOnly: false };
    // exec failed at the OS level (binary on PATH vanished mid-session?);
    // fall through to the status patch.
  }
  await client.updateCard(latest.id, { status: "todo" }, latest.version);
  await client.addComment(
    latest.id,
    "Stale-claim sweep: moved to todo via status patch (CLI has no release verb; " +
      "owner left set — use HTTP backend /cards connect to clear ownership).",
  );
  return {
    clearedOwner: false,
    statusOnly: true,
    note: "CLI has no release verb; owner left set — /cards connect (HTTP) for full recovery",
  };

}