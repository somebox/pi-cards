// paged /v1/events catch-up feed (cards §5.1 + docs/events/integration.md).
//
// Live SSE is great for the "now" path, but the feed→live handoff is not
// atomic: between the last id we have and the moment SSE opens, a card may
// have moved. The cards operational contract (integration.md:290-329) is to
// (1) page /v1/events from the persisted cursor, then (2) open SSE, then
// (3) page once more to close the handoff race. This module owns step (1)
// and (3); the board wires them around the SSE open.
//
// We keep the helper out of CardsClient because the feed is HTTP-only and
// not part of the abstract contract — backends-cli never streams events.
// The HTTP client (src/backend-http.ts) already encapsulates fetch + auth
// but doesn't model a typed feed; we keep this surface narrow: just the
// URL shape + paging.
import { CardsError } from "./client.ts";

/** One event as served by GET /v1/events (see internal/httpapi/api.go:540-560). */
export interface EventFeedItem {
  id: number;
  type: string;
  card_id?: string;
  actor?: string;
  at?: string;
  board_id?: string;
  scope?: string;
  diff?: unknown;
  [k: string]: unknown;
}

export interface PageEventsOptions {
  /** Base URL (e.g. http://127.0.0.1:8787). */
  baseUrl: string;
  /** Last durable SSE id; 0 (or undefined) to start from the beginning. */
  since?: number;
  /** Optional board scope — events filtered to the board's card types. */
  boardId?: string;
  /** Max items per HTTP request. Server caps at 500; default 200 to leave
   *  headroom. */
  limit?: number;
  /** Actor identity for the X-Work-Cards-Actor header. */
  actor: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Cancellation (e.g. from a board reload that's been superseded). */
  signal?: AbortSignal;
}

export interface FeedPage {
  items: EventFeedItem[];
  /** ID to pass as `?since=` for the next page; "" when the server is done. */
  nextCursor: string;
}

/**
 * Fetch one page of the feed. The server returns {items, next_cursor} where
 * next_cursor is the last id in the page (or "" when the page is terminal).
 */
export async function pageEventsFeed(opts: PageEventsOptions): Promise<FeedPage> {
  const url = buildFeedUrl(opts);
  const fetchFn = opts.fetchFn ?? fetch;
  const res = await fetchFn(url, {
    headers: { "X-Work-Cards-Actor": opts.actor, Accept: "application/json" },
    signal: opts.signal,
  });
  const text = await res.text();
  if (!res.ok) throw CardsError.fromHttp(res.status, text);
  const body = JSON.parse(text === "" ? "{}" : text) as {
    items?: EventFeedItem[];
    next_cursor?: string;
  };
  const items = Array.isArray(body.items) ? body.items : [];
  const nextCursor = typeof body.next_cursor === "string" ? body.next_cursor : "";
  return { items, nextCursor };
}

function buildFeedUrl(opts: PageEventsOptions): string {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams();
  const since = opts.since ?? 0;
  if (since > 0) params.set("since", String(since));
  if (opts.boardId) params.set("board_id", opts.boardId);
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  const qs = params.toString();
  return `${base}/v1/events${qs ? `?${qs}` : ""}`;
}

/**
 * Walk the feed from `since` to the end, yielding items in ascending id
 * order. The caller is expected to have already opened an SSE stream (per
 * the cards handoff pattern); we don't try to "race" the server. If the
 * caller aborts, we stop.
 */
export async function* pageAllEvents(
  opts: PageEventsOptions,
): AsyncIterable<EventFeedItem> {
  let cursor = String(opts.since ?? 0);
  const limit = opts.limit ?? 200;
  // Cap iterations to bound work even on a misbehaving server.
  for (let i = 0; i < 200; i++) {
    if (opts.signal?.aborted) return;
    const page = await pageEventsFeed({ ...opts, since: Number(cursor) || 0, limit });
    for (const ev of page.items) yield ev;
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
  }
  throw new CardsError(
    "feed_too_long",
    "paged through 200 feed pages without a terminal next_cursor — bailing out",
  );
}
