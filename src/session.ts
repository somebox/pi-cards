// Session state + backend resolution (spec §5.1/§5.2). One SessionState per
// pi session; /cards connect re-resolves.
import { CardsError, type Card, type CardsClient } from "./client.ts";
import { CliCardsClient } from "./backend-cli.ts";
import { HttpCardsClient } from "./backend-http.ts";
import type { CardsConfig } from "./config.ts";
import { readWorkspaceDef, resolveActor, resolveWorkspaceDir } from "./resolve.ts";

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

/** The resolved client, or a loud not_connected error (spec: guide recovery). */
export function requireClient(s: SessionState = session): CardsClient {
  if (!s.client) {
    throw new CardsError("not_connected", "no cards backend resolved — run /cards connect first");
  }
  return s.client;
}

export interface ResolveOptions {
  /** Override the configured URL for this resolution (/cards connect <url>). */
  urlOverride?: string;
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
  const dir = resolveWorkspaceDir({ setting: cfg.workspace, startDir: cwd });
  const defaultUser = readWorkspaceDef(dir).settings?.default_user;
  const actor = resolveActor({ setting: cfg.actor, defaultUser, suffix: cfg.actorSuffix });

  s.workspaceDir = dir;
  s.actor = actor;
  s.board = cfg.board;
  s.client = undefined;
  s.mode = undefined;
  s.url = undefined;
  s.fallbackReason = undefined;

  const explicitUrl = opts.urlOverride ?? cfg.url ?? process.env.CARDS_URL;
  if (explicitUrl) {
    try {
      const client = new HttpCardsClient({ baseUrl: explicitUrl, actor, fetchFn });
      await client.verifyWorkspace(dir);
      s.client = client;
      s.mode = "http";
      s.url = explicitUrl;
      return s;
    } catch (err) {
      // Keep the CLI fallback for unavailable servers, but do not hide HTTP
      // errors, malformed responses, or workspace mismatches behind it.
      if (!isNetworkFailure(err)) throw err;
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
  s.client = new CliCardsClient({ workspace: dir, actor });
  s.mode = "cli";
  return s;
}
