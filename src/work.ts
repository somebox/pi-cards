// Card execution (spec §6.5): preflight → claim → prompt → subagent →
// close-out (worklog, comment, transition). Pure decisions are exported for
// unit tests; runCard takes all side effects via injected deps.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Card, CardsClient } from "./client.ts";
import type { CardsConfig } from "./config.ts";
import { formatError } from "./format.ts";
import { shortId, type SessionState } from "./session.ts";
import { runners } from "./runner-registry.ts";
import { formatDuration } from "./runner-types.ts";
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
    let latest = await client.getCard(current.id);

    // Work log entry only when THIS card's type declares work_log (board-wide
    // some() was wrong: research-goal/infra-task lack the field and 422).
    if (deps.workLogTypes.has(current.type_id)) {
      const headAfter = (await gitHead(deps.exec, deps.cwd)) ?? headAtClaim ?? "unknown";
      try {
        await client.appendEntry(
          current.id,
          "work_log",
          {
            author: session.actor,
            commit_hash: headAfter,
            notes: out.summary || (ok ? "completed" : "failed"),
            timestamp: now().toISOString(),
          },
          latest.version,
        );
        out.workLogAppended = true;
        latest = await client.getCard(current.id);
      } catch (err) {
        // Don't abort comment/transition for a bookkeeping miss — surface it.
        const detail = formatError(err);
        out.error = out.error ? `${out.error}; work_log: ${detail}` : `work_log: ${detail}`;
      }
    }

    // Completion/failure comment with diff stat.
    const diffstat = headAtClaim ? await gitDiffStat(deps.exec, deps.cwd, headAtClaim) : "";
    const body =
      decision.kind === "success"
        ? `completed by ${session.actor} (subagent run)${diffstat ? `\n\n${diffstat}` : ""}${out.summary ? `\n\n${out.summary}` : ""}`
        : `failed: ${result.error ?? "subagent error"}${out.summary ? `\n\n${out.summary}` : ""}`;
    await client.addComment(current.id, body);
    out.commentPosted = true;

    // Transition.
    if (decision.transition) {
      latest = await client.getCard(current.id);
      await client.updateCard(current.id, { status: decision.transition }, latest.version);
      out.transition = decision.transition;
    }

    // Release on failure unless --keep.
    if (decision.release) {
      latest = await client.getCard(current.id);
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
    const take = () =>
      client.takeNext({
        assign_to: session.actor,
        status,
        type_id: opts.type_id,
        board_id: board,
      });
    // {card:null} is race-vs-empty ambiguous — re-issue once (api-surface §11).
    let next: Card | null;
    try {
      next = (await take()) ?? (await take());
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
