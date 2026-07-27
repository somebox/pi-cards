// Session state + backend resolution (spec §5.1/§5.2). One SessionState per
// pi session; /cards connect re-resolves.
import { CardsError, type Card, type CardsClient } from "./client.ts";
import { CliCardsClient } from "./backend-cli.ts";
import { HttpCardsClient } from "./backend-http.ts";
import type { CardsConfig } from "./config.ts";
import { readWorkspaceDef, resolveActor, resolveWorkspaceDir } from "./resolve.ts";

const DEFAULT_PROBE_URL = "http://127.0.0.1:8787";

export class SessionState {
  client?: CardsClient;
  actor = "";
  workspaceDir = "";
  board?: string;
  mode?: "http" | "cli";
  url?: string;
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
  probeTimeoutMs?: number;
  /** Override the configured URL for this resolution (/cards connect <url>). */
  urlOverride?: string;
  fetchFn?: typeof fetch;
}

/**
 * Resolve workspace + actor + backend (spec §5.1/§5.2/§5.4):
 * explicit URL (config/CARDS_URL/override) → HTTP; else probe the default
 * server URL — a match on workspace id selects HTTP, a mismatch or no
 * answer falls back to the serverless CLI (never an error).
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

  const explicitUrl = opts.urlOverride ?? cfg.url ?? process.env.CARDS_URL;
  if (explicitUrl) {
    const client = new HttpCardsClient({ baseUrl: explicitUrl, actor, fetchFn });
    await client.verifyWorkspace(dir);
    s.client = client;
    s.mode = "http";
    s.url = explicitUrl;
    return s;
  }

  // Probe the default server: answers AND ids match → HTTP; otherwise CLI.
  let probedId: string | undefined;
  try {
    const res = await fetchFn(`${DEFAULT_PROBE_URL}/v1/workspace`, {
      signal: AbortSignal.timeout(opts.probeTimeoutMs ?? 800),
    });
    if (res.ok) {
      const payload = (await res.json()) as { workspace?: { id?: string } };
      probedId = payload.workspace?.id;
    }
  } catch {
    probedId = undefined;
  }
  const localId = readWorkspaceDef(dir).id;
  if (probedId !== undefined && probedId === localId) {
    const client = new HttpCardsClient({ baseUrl: DEFAULT_PROBE_URL, actor, fetchFn });
    await client.verifyWorkspace(dir);
    s.client = client;
    s.mode = "http";
    s.url = DEFAULT_PROBE_URL;
    return s;
  }

  s.client = new CliCardsClient({ workspace: dir, actor });
  s.mode = "cli";
  return s;
}
