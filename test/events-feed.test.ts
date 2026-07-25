// /v1/events paged catch-up feed — URL shape, paging, abort.
import assert from "node:assert/strict";
import test from "node:test";
import { pageEventsFeed, pageAllEvents } from "../src/events-feed.ts";

interface CapturedRequest {
  url: string;
  init?: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("pageEventsFeed: builds URL with since, board_id, and limit; sends actor header", async () => {
  const captured: CapturedRequest[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    captured.push({ url, init });
    return jsonResponse({ items: [], next_cursor: "" });
  }) as unknown as typeof fetch;
  const page = await pageEventsFeed({
    baseUrl: "http://127.0.0.1:8787/",
    since: 42,
    boardId: "engineering",
    limit: 250,
    actor: "foz-pi",
    fetchFn,
  });
  assert.deepEqual(page, { items: [], nextCursor: "" });
  const req = captured[0]!;
  assert.equal(req.url, "http://127.0.0.1:8787/v1/events?since=42&board_id=engineering&limit=250");
  const headers = req.init?.headers as Record<string, string> | undefined;
  assert.equal(headers?.["X-Work-Cards-Actor"], "foz-pi");
});

test("pageEventsFeed: since=0 is omitted (server treats absent as start-of-stream)", async () => {
  const captured: CapturedRequest[] = [];
  const fetchFn = (async (url: string) => {
    captured.push({ url });
    return jsonResponse({ items: [], next_cursor: "" });
  }) as unknown as typeof fetch;
  await pageEventsFeed({ baseUrl: "http://x", actor: "foz", fetchFn });
  assert.equal(captured[0]!.url, "http://x/v1/events");
});

test("pageEventsFeed: HTTP error surfaces as a structured CardsError", async () => {
  const fetchFn = (async () => jsonResponse({ error: "boom", message: "no good" }, 503)) as unknown as typeof fetch;
  await assert.rejects(
    () => pageEventsFeed({ baseUrl: "http://x", actor: "foz", fetchFn }),
    (err: Error) => err.name === "CardsError" && /no good/.test(err.message),
  );
});

test("pageAllEvents: walks pages via next_cursor and yields in order", async () => {
  const captured: string[] = [];
  // Two pages then a terminal empty page; the first uses since=0 then since=10 then since=15.
  const responses: Record<string, unknown> = {
    "http://x/v1/events?limit=200": {
      items: [{ id: 10, type: "card_created" }, { id: 11, type: "card_updated" }],
      next_cursor: "11",
    },
    "http://x/v1/events?since=11&limit=200": {
      items: [{ id: 12, type: "card_commented" }, { id: 13, type: "card_commented" }],
      next_cursor: "13",
    },
    "http://x/v1/events?since=13&limit=200": { items: [], next_cursor: "" },
  };
  const fetchFn = (async (url: string) => {
    captured.push(url);
    const body = responses[url.split("?")[0] === "http://x/v1/events" ? url : url] ?? {
      items: [],
      next_cursor: "",
    };
    return jsonResponse(body);
  }) as unknown as typeof fetch;
  const got: number[] = [];
  for await (const ev of pageAllEvents({ baseUrl: "http://x", actor: "foz", fetchFn })) {
    got.push(ev.id as number);
  }
  assert.deepEqual(got, [10, 11, 12, 13], "yields each event once in id order");
  assert.equal(captured.length, 3, "walked all three pages");
});

test("pageAllEvents: stops on a terminal page (next_cursor missing/empty)", async () => {
  const fetchFn = (async () => jsonResponse({ items: [{ id: 1, type: "noop" }] })) as unknown as typeof fetch;
  const got: number[] = [];
  for await (const ev of pageAllEvents({ baseUrl: "http://x", actor: "foz", fetchFn })) {
    got.push(ev.id as number);
  }
  assert.deepEqual(got, [1]);
});

test("pageAllEvents: abort signal halts the walk without throwing", async () => {
  // 1st call yields one item and reports next_cursor so the walker loops.
  // The abort is scheduled to fire after the first fetch returns but
  // before the walker's second iteration begins.
  let calls = 0;
  const controller = new AbortController();
  const fetchFn = (async () => {
    calls += 1;
    if (calls === 1) {
      queueMicrotask(() => controller.abort());
      return jsonResponse({ items: [{ id: 1, type: "noop" }], next_cursor: "1" });
    }
    throw new DOMException("aborted", "AbortError");
  }) as unknown as typeof fetch;
  const got: number[] = [];
  await assert.doesNotReject(async () => {
    for await (const ev of pageAllEvents({
      baseUrl: "http://x",
      actor: "foz",
      fetchFn,
      signal: controller.signal,
    })) {
      got.push(ev.id as number);
    }
  });
  assert.deepEqual(got, [1], "yields the one item, then aborts before a second fetch");
});
