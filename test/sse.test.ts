// SSE cursor + parse regression tests (P0 SSE resume, post-cards 7cd5bd1).
// Kept separate from board-ui.test.ts so the SSE contract has its own home.
import assert from "node:assert/strict";
import test from "node:test";
import { parseSseChunk, SseStream } from "../src/sse.ts";

// ---------- parser ----------

test("parseSseChunk: ephemeral event with no id is yielded, cursor not set", () => {
  // cards commit 7cd5bd1 — writeSSEEvent only emits "id: N" when e.ID > 0.
  // Ephemeral condition events ship with no id; we must surface them to
  // the listener but NOT clobber its last durable cursor.
  const { events, rest } = parseSseChunk("event: card_heartbeat\ndata: {\"ok\":true}\n\n");
  assert.equal(events.length, 1);
  assert.equal(events[0].id, undefined);
  assert.equal(events[0].event, "card_heartbeat");
  assert.equal(events[0].data, '{"ok":true}');
  assert.equal(rest, "");
});

test("parseSseChunk: empty-value id field is treated as no id (no cursor regression)", () => {
  const { events } = parseSseChunk("id:\nevent: x\ndata: {}\n\n");
  assert.equal(events.length, 1);
  assert.equal(events[0].id, undefined, "id: with empty value must not surface as empty string");
});

test("parseSseChunk: mixed durable + ephemeral keeps durable id parseable", () => {
  // The wire order: durable id=42, ephemeral no id, durable id=43.
  const { events } = parseSseChunk(
    "id: 42\nevent: card_created\ndata: {}\n\n" +
      "event: card_heartbeat\ndata: {}\n\n" +
      "id: 43\nevent: card_updated\ndata: {}\n\n",
  );
  assert.equal(events.length, 3);
  assert.equal(events[0].id, "42");
  assert.equal(events[1].id, undefined);
  assert.equal(events[2].id, "43");
});

test("parseSseChunk: ': dropped, reconnect' comment line is ignored", () => {
  const { events, rest } = parseSseChunk(": dropped, reconnect\n\nid: 9\ndata: {}\n\n");
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "9");
  assert.equal(rest, "");
});

// ---------- stream / cursor ----------

function streamResponse(chunks: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

test("SseStream: ephemeral frame between two durable ones does not reset lastEventId", async () => {
  let capturedHeaders: Record<string, string> | undefined;
  const fetchFn = (async (_url: string, init?: { headers?: Record<string, string> }) => {
    capturedHeaders = init?.headers;
    return streamResponse([
      "id: 100\nevent: card_created\ndata: {}\n\n",
      "event: card_heartbeat\ndata: {}\n\n", // no id — must not clobber 100
      "id: 101\nevent: card_updated\ndata: {}\n\n",
    ]);
  }) as unknown as typeof fetch;
  const seen: Array<{ id?: string; event?: string }> = [];
  await new Promise<void>((resolve, reject) => {
    const s = new SseStream({
      url: "http://x/v1/events/stream",
      fetchFn,
      lastEventId: "99",
      onEvent: (e) => seen.push({ id: e.id, event: e.event }),
      onEnd: (err) => (err ? reject(err as Error) : resolve()),
    });
    s.start();
  });
  assert.equal(seen.length, 3);
  assert.equal(seen[0].id, "100");
  assert.equal(seen[1].id, undefined, "ephemeral frame surfaces without an id");
  assert.equal(seen[2].id, "101");
  assert.equal(capturedHeaders?.["Last-Event-ID"], "99", "header sent on first connect");
});

test("SseStream: lastEventId reflects the most recent DURABLE id, never the ephemeral one", async () => {
  const fetchFn = (async () =>
    streamResponse([
      "id: 50\nevent: a\ndata: {}\n\n",
      "event: ephemeral\ndata: {}\n\n",
    ])) as unknown as typeof fetch;
  const s = new SseStream({
    url: "http://x/v1/events/stream",
    fetchFn,
    onEvent: () => {},
  });
  const ended = new Promise<void>((resolve) => {
    (s as unknown as { opts: { onEnd: (e?: unknown) => void } }).opts.onEnd = () => resolve();
  });
  s.start();
  await ended;
  assert.equal(s.lastEventId, "50", "ephemeral frame must not overwrite the durable cursor");
});
