// Session state + backend resolution (spec §5.1/§5.2). One SessionState per
// pi session; /cards connect re-resolves.
import { CardsError, type Card, type CardsClient } from "./client.ts";
import { CliCardsClient } from "./backend-cli.ts";
import { HttpCardsClient } from "./backend-http.ts";
import type { CardsConfig } from "./config.ts";
import {
  inspectWorkspaceResolution,
  readWorkspaceDef,
  resolveActor,
  resolveCardsBin,
  type ResolvedBin,
  type WorkspaceSource,
} from "./resolve.ts";

export interface ResolutionReport {
  ok: boolean;
  cwd: string;
  workspaceDir?: string;
  workspaceSource?: WorkspaceSource;
  searched: string[];
  mode?: "http" | "cli";
  url?: string;
  bin: ResolvedBin;
  errorCode?: "no_workspace" | "ambiguous_workspace" | "http_error" | "unknown";
  error?: string;
}

export class SessionState {
  client?: CardsClient;
  actor = "";
  workspaceDir = "";
  board?: string;
  mode?: "http" | "cli";
  url?: string;
  /** Set when resolveSession tried HTTP (explicit URL) but the server was
   *  unreachable, and we fell back to CLI for agentic continuity. The caller
   *  surfaces an info notification with a /cards serve hint so the user
   *  knows their HTTP config is being ignored without treating it as a
   *  failure — CLI is the first-choice backend for agents, not a degraded
   *  mode. Cleared on each resolveSession call. */
  fallbackReason?: { url: string; reason: string; workspace: string };
  /** Last backend resolution outcome (success or failure), for diagnostics. */
  lastResolution?: ResolutionReport;
  /** Set after the actor is registered as a workspace user (spec §5.4). */
  actorRegistered = false;
  /** Set by any successful mutation; consumed by autoExport:"idle". */
  dirty = false;
  /** Card claimed by this session (for interim worklog-on-turn). */
  /** Result of the one-shot `cards release --help` probe (cards c3d8546+).
   *  Undefined = not yet probed; resolve to the cached value before any
   *  release call. HTTP sessions should skip the probe (HTTP /release works
   *  regardless of binary version). */
  releaseVerb?: "supported" | "unsupported" | "absent";
  activeWorkCard?: string;
  /** Last git HEAD seen by the turn-end interim worklog. */
  lastSeenHead?: string;
  /** leading-8 short id → full id, refreshed on every list/get. */
  readonly shortIds = new Map<string, string>();
  /** leading-8 short id → card title (for #mention expansion). */
  readonly titles = new Map<string, string>();

  refreshShortIds(cards: Card[]): void {
    for (const c of cards) {
      this.shortIds.set(shortId(c.id), c.id);
      this.titles.set(shortId(c.id), c.title);
    }
  }
}

/** leading-8 hex prefix after `card_` (core.ResolveCard rule; NOT last-8). */
export function shortId(fullId: string): string {
  return fullId.replace(/^card_/, "").slice(0, 8);
}

/** Module-level session singleton, wired by src/index.ts on session_start. */
export const session = new SessionState();

/** Build a recovery-oriented not_connected message using lastResolution when available. */
export function formatNotConnectedMessage(s: SessionState): string {
  const r = s.lastResolution;
  if (!r) {
    return "no cards backend resolved — run /cards connect first";
  }
  if (r.errorCode === "no_workspace") {
    const binHint = r.bin.found
      ? ""
      : "cards CLI not installed (install: `go install github.com/somebox/cards/cmd/cards@latest`). ";
    return (
      `no cards workspace found for ${r.cwd} (checked: ${r.searched.join(", ")}). ` +
      "This project does not have a Cards workspace — stop here and do not search other repos or databases; report this status and setup options to the user. " +
      binHint +
      "To set up a board here: `cards init`. To connect to an existing one: `/cards connect <path|url>`."
    );
  }
  return `cards backend not connected (${r.error ?? "unknown error"}) — run /cards connect to retry`;
}

/** Human- and agent-readable status summary (never throws). */
export function formatSessionStatus(s: SessionState): string {
  const r = s.lastResolution;
  if (s.client) {
    const lines = [
      "status: connected",
      `workspace: ${s.workspaceDir}${r?.workspaceSource ? ` (via ${r.workspaceSource})` : ""}`,
      `backend: ${
        s.mode === "http"
          ? `http (${s.url})`
          : `cli (${r?.bin.bin ?? "cards"}${r?.bin.found === false ? " — NOT FOUND" : ""})`
      }`,
      `actor: ${s.actor || "(unset)"}`,
      `board: ${s.board ?? "(workspace default)"}`,
    ];
    if (s.fallbackReason) {
      lines.push(
        `fallback: HTTP ${s.fallbackReason.url} unreachable (${s.fallbackReason.reason}) — using CLI; run /cards serve for browser UI`,
      );
    }
    if (s.mode === "cli" && r && !r.bin.found) {
      lines.push(
        `warning: cards binary not found (checked: ${r.bin.checked.join(", ")}). Install: go install github.com/somebox/cards/cmd/cards@latest`,
      );
    }
    return lines.join("\n");
  }

  const bin = r?.bin ?? resolveCardsBin();
  const lines = [
    "status: not_connected",
    `cwd: ${r?.cwd ?? process.cwd()}`,
    `reason: ${r?.error ?? "no cards backend resolved yet"}`,
    `searched: ${r?.searched.length ? r.searched.join(", ") : "(none)"}`,
    `cards cli: ${bin.found ? `${bin.resolvedPath ?? bin.bin} (${bin.source})` : `not found (checked: ${bin.checked.join(", ")})`}`,
  ];
  if (!r || r.errorCode === "no_workspace") {
    lines.push(
      "note: this project has no Cards workspace — stop here and do not search other repos or databases; report this status and the setup options below to the user.",
    );
  }
  lines.push("next steps:");
  if (!bin.found) {
    lines.push("  - Install cards CLI: go install github.com/somebox/cards/cmd/cards@latest");
  }
  if (!r || r.errorCode === "no_workspace") {
    lines.push("  - Create a cards workspace in this repo: cards init");
    lines.push("  - Or connect to an existing workspace or server: /cards connect <path|url>");
  } else {
    lines.push("  - Fix the error above and run: /cards connect");
  }
  return lines.join("\n");
}

/** The resolved client, or a loud not_connected error (spec: guide recovery). */
export function requireClient(s: SessionState = session): CardsClient {
  if (!s.client) {
    throw new CardsError("not_connected", formatNotConnectedMessage(s));
  }
  return s.client;
}

export interface ResolveOptions {
  /** Override the configured URL for this resolution (/cards connect <url>). */
  urlOverride?: string;
  /** Override the configured workspace for this resolution (/cards connect <path>). */
  workspaceOverride?: string;
  fetchFn?: typeof fetch;
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** True only for transport/connectivity failures; HTTP and validation errors must remain visible. */
function isNetworkFailure(error: unknown): boolean {
  const pending: unknown[] = [error];
  const visited = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || (typeof current !== "object" && typeof current !== "function") || visited.has(current)) continue;
    visited.add(current);

    if (current instanceof TypeError && current.message === "fetch failed") return true;
    const candidate = current as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof candidate.code === "string" && NETWORK_ERROR_CODES.has(candidate.code)) return true;
    if (candidate.cause) pending.push(candidate.cause);
    if (Array.isArray(candidate.errors)) pending.push(...candidate.errors);
  }
  return false;
}

/**
 * Resolve workspace + actor + backend (spec §5.1/§5.2/§5.4).
 *
 * CLI is the first-choice backend for agentic use — it works without a
 * server and never creates a hard dependency on `cards serve` being up.
 * HTTP is opt-in only: a URL is configured (cfg.url / CARDS_URL) or passed
 * explicitly via /cards connect <url>. When an explicit URL is set but the
 * server is unreachable, we fall back to CLI and stash the reason on
 * `s.fallbackReason` so the caller can inform (not warn) the user with a
 * hint to start the server when they want to view it (`/cards serve`).
 */
export async function resolveSession(
  s: SessionState,
  cwd: string,
  cfg: CardsConfig,
  opts: ResolveOptions = {},
): Promise<SessionState> {
  const fetchFn = opts.fetchFn ?? fetch;
  const bin = resolveCardsBin();

  s.client = undefined;
  s.mode = undefined;
  s.url = undefined;
  s.fallbackReason = undefined;
  s.lastResolution = undefined;

  let wsRes;
  try {
    wsRes = inspectWorkspaceResolution({
      setting: opts.workspaceOverride ?? cfg.workspace,
      startDir: cwd,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    s.lastResolution = {
      ok: false,
      cwd,
      searched: [opts.workspaceOverride ?? cfg.workspace ?? cwd],
      bin,
      errorCode: msg.includes("ambiguous workspace") ? "ambiguous_workspace" : "unknown",
      error: msg,
    };
    throw err;
  }

  const dir = wsRes.dir;
  if (!wsRes.exists) {
    const msg = `no workspace definition at ${dir}/definitions/workspace.json`;
    s.workspaceDir = dir;
    s.lastResolution = {
      ok: false,
      cwd,
      workspaceDir: dir,
      workspaceSource: wsRes.source,
      searched: wsRes.searched,
      bin,
      errorCode: "no_workspace",
      error: msg,
    };
    throw new Error(msg);
  }

  let defaultUser: string | undefined;
  try {
    defaultUser = readWorkspaceDef(dir).settings?.default_user;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    s.workspaceDir = dir;
    s.lastResolution = {
      ok: false,
      cwd,
      workspaceDir: dir,
      workspaceSource: wsRes.source,
      searched: wsRes.searched,
      bin,
      errorCode: "unknown",
      error: msg,
    };
    throw err;
  }

  const actor = resolveActor({ setting: cfg.actor, defaultUser, suffix: cfg.actorSuffix });
  s.workspaceDir = dir;
  s.actor = actor;
  s.board = cfg.board;

  const explicitUrl = opts.urlOverride ?? cfg.url ?? process.env.CARDS_URL;
  if (explicitUrl) {
    try {
      const client = new HttpCardsClient({ baseUrl: explicitUrl, actor, fetchFn });
      await client.verifyWorkspace(dir);
      s.client = client;
      s.mode = "http";
      s.url = explicitUrl;
      s.lastResolution = {
        ok: true,
        cwd,
        workspaceDir: dir,
        workspaceSource: wsRes.source,
        searched: wsRes.searched,
        mode: "http",
        url: explicitUrl,
        bin,
      };
      return s;
    } catch (err) {
      // Keep the CLI fallback for unavailable servers, but do not hide HTTP
      // errors, malformed responses, or workspace mismatches behind it.
      if (!isNetworkFailure(err)) {
        s.lastResolution = {
          ok: false,
          cwd,
          workspaceDir: dir,
          workspaceSource: wsRes.source,
          searched: wsRes.searched,
          url: explicitUrl,
          bin,
          errorCode: "http_error",
          error: err instanceof Error ? err.message : String(err),
        };
        throw err;
      }
      s.fallbackReason = {
        url: explicitUrl,
        reason: err instanceof Error ? err.message : String(err),
        workspace: dir,
      };
    }
  }

  // CLI is the unconditional default for agentic use. To use HTTP, set
  // cfg.url / CARDS_URL or run `/cards connect <url>`. To view the board in
  // a browser, run `/cards serve` (it starts `cards serve` and prints the
  // URL).
  s.client = new CliCardsClient({ workspace: dir, actor, bin: bin.found ? bin.bin : undefined });
  s.mode = "cli";
  s.lastResolution = {
    ok: true,
    cwd,
    workspaceDir: dir,
    workspaceSource: wsRes.source,
    searched: wsRes.searched,
    mode: "cli",
    bin,
  };
  return s;
}
