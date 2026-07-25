// Minimal SSE client for /v1/events/stream (HTTP mode only, spec §5.1).
// Wire format (internal/httpapi/sse.go): "id: <n>\nevent: <type>\ndata: <json>\n\n".
// Resume: Last-Event-ID header with the last numeric id.
//
// Ephemeral events deliberately omit the "id:" field (cards commit 7cd5bd1,
// see internal/httpapi/sse.go writeSSEEvent) so they don't reset the
// listener's last durable cursor. We only advance lastEventId when a frame
// carries a non-empty id — otherwise a reconnect would omit Last-Event-ID
// and silently skip catch-up.
export interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

/**
 * Parse complete SSE frames off a buffer; returns the events and the
 * unparsed remainder (partial trailing frame). Comment lines (":" prefix,
 * e.g. ": keepalive", ": dropped, reconnect") carry no field and are
 * ignored per the SSE spec; the cards server uses them for liveness and
 * slow-consumer signaling.
 */
export function parseSseChunk(buffer: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  let rest = buffer;
  for (;;) {
    const idx = rest.indexOf("\n\n");
    if (idx === -1) break;
    const frame = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    const ev: SseEvent = {};
    for (const line of frame.split("\n")) {
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      const field = line.slice(0, colon);
      const value = line.slice(colon + 1).replace(/^ /, "");
      if (field === "id") {
        // Ephemeral events may carry "id:" with an empty value; treat that
        // as "no id" so the cursor isn't blanked.
        if (value !== "") ev.id = value;
      } else if (field === "event") {
        ev.event = value;
      } else if (field === "data") {
        ev.data = ev.data === undefined ? value : `${ev.data}\n${value}`;
      }
    }
    if (ev.id !== undefined || ev.event !== undefined || ev.data !== undefined) {
      events.push(ev);
    }
  }
  return { events, rest };
}

export interface SseStreamOptions {
  url: string;
  fetchFn?: typeof fetch;
  onEvent: (e: SseEvent) => void;
  /** Called when the stream errors or ends; the caller may reconnect with lastId. */
  onEnd?: (err: unknown) => void;
  lastEventId?: string;
}

/** One-shot SSE connection. Reconnect = construct a new one with lastId. */
export class SseStream {
  private readonly controller = new AbortController();
  private readonly opts: SseStreamOptions;
  private lastId?: string;
  private started = false;

  constructor(opts: SseStreamOptions) {
    this.opts = opts;
    this.lastId = opts.lastEventId;
  }

  get lastEventId(): string | undefined {
    return this.lastId;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.run().catch((err) => {
      if (!this.controller.signal.aborted) this.opts.onEnd?.(err);
    });
  }

  private async run(): Promise<void> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (this.lastId) headers["Last-Event-ID"] = this.lastId;
    const res = await fetchFn(this.opts.url, { headers, signal: this.controller.signal });
    if (!res.ok) throw new Error(`SSE ${res.status} for ${this.opts.url}`);
    if (!res.body) throw new Error("SSE response has no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = parseSseChunk(buffer);
      buffer = rest;
      for (const ev of events) {
        // Only advance the cursor when the frame carries a non-empty id.
        // Ephemeral events deliberately omit the id; overwriting with
        // undefined or "" would break resume on reconnect.
        if (ev.id !== undefined && ev.id !== "") this.lastId = ev.id;
        this.opts.onEvent(ev);
      }
    }
    this.opts.onEnd?.(undefined);
  }

  close(): void {
    this.controller.abort();
  }
}
