// SSE parser + stream tests; mention expansion + autocomplete matcher tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSseChunk, SseStream } from "../src/sse.ts";
import { expandMentions, matchMentionPrefix } from "../src/context.ts";

// ---------- SSE ----------

test("parseSseChunk: full frames, multi-line data, partial tail", () => {
  const { events, rest } = parseSseChunk(
    "id: 41\nevent: card_updated\ndata: {\"a\":1}\n\nid: 42\ndata: line1\ndata: line2\n\nid: 43\nda",
  );
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { id: "41", event: "card_updated", data: '{"a":1}' });
  assert.deepEqual(events[1], { id: "42", data: "line1\nline2" });
  assert.equal(rest, "id: 43\nda");
});

test("parseSseChunk: comment/keepalive lines ignored", () => {
  const { events, rest } = parseSseChunk(": keepalive\n\n");
  assert.equal(events.length, 0);
  assert.equal(rest, "");
});

function streamResponse(chunks: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

test("SseStream: dispatches events, tracks lastId, sends Last-Event-ID", async () => {
  const seen: string[] = [];
  let capturedHeaders: Record<string, string> | undefined;
  const fetchFn = (async (_url: string, init?: { headers?: Record<string, string> }) => {
    capturedHeaders = init?.headers;
    return streamResponse(["id: 7\nevent: card_created\ndata: {}\n\n", "id: 8\ndata: {}\n\n"]);
  }) as unknown as typeof fetch;
  const events: Array<{ id?: string; data?: string }> = [];
  await new Promise<void>((resolve, reject) => {
    const s = new SseStream({
      url: "http://x/v1/events/stream",
      fetchFn,
      lastEventId: "6",
      onEvent: (e) => events.push(e),
      onEnd: (err) => (err ? reject(err as Error) : resolve()),
    });
    s.start();
    seen.push("started");
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].id, "7");
  assert.equal(capturedHeaders?.["Last-Event-ID"], "6");
  assert.deepEqual(seen, ["started"]);
});

// ---------- mentions ----------

test("expandMentions: known short ids expand with title, unknown pass through", () => {
  const lookup = (short: string) =>
    short === "0391870a" ? { id: "card_x", title: "Thin harness" } : undefined;
  assert.equal(
    expandMentions("see #0391870a and #deadbeef please", lookup),
    'see [#0391870a "Thin harness"] and #deadbeef please',
  );
  assert.equal(expandMentions("no mentions here", lookup), null);
  assert.equal(expandMentions("#0391870a", lookup), '[#0391870a "Thin harness"]');
  // Punctuation-adjacent mention still expands.
  assert.equal(expandMentions("(#0391870a)", lookup), '([#0391870a "Thin harness"])');
});

test("matchMentionPrefix: trailing #partial before cursor", () => {
  assert.deepEqual(matchMentionPrefix("work on #03", 11), { prefix: "#03", start: 8 });
  assert.equal(matchMentionPrefix("plain text", 10), null);
  assert.deepEqual(matchMentionPrefix("#", 1), { prefix: "#", start: 0 });
});

test("board-ui module loads under node type-stripping (erasable-syntax guard)", async () => {
  // command.ts imports board-ui lazily (TUI mode only), so no other test
  // forces Node to parse it. Node's strip-only mode rejects non-erasable
  // TS (parameter properties, enums) at import time — pin that here.
  const mod = await import("../src/board-ui.ts");
  assert.ok(typeof mod.openBoard === "function");
  assert.ok(typeof mod.CardsBoardComponent === "function");
});
