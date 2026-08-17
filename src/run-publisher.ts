// Throttled run-progress publisher (P1.2): the ONE writer that puts a run's
// lifecycle onto the card. Start and terminal publish immediately; phase
// edges are coalesced behind a floor interval so multi-minute runs leave a
// readable trail instead of write spam. All writes are serialized per run
// (one in-flight at a time) and progress failures never break the run.
import { isVersionConflict, type Card } from "./client.ts";
import {
  buildRunComment,
  buildWorkLogEntry,
  type RunMarker,
  type RunTerminalEvent,
} from "./run-log.ts";

/** Minimal client slice the publisher needs (tests fake this). */
export interface RunPublisherClient {
  getCard(id: string): Promise<Card>;
  appendEntry(
    id: string,
    field: string,
    entry: Record<string, unknown>,
    version: number,
  ): Promise<unknown>;
  addComment(id: string, body: string): Promise<unknown>;
}

export interface RunPublisherOptions {
  client: RunPublisherClient;
  cardId: string;
  runId: string;
  actor: string;
  /** Card's type declares work_log; without it only start/terminal comments go out. */
  hasWorkLog: boolean;
  /** Best-known commit for entries (claim head is fine for phase ticks). */
  commitHash: () => string;
  /** Min ms between non-terminal publishes (work.publishFloorMs; default 20s). */
  floorMs?: number;
  /** Progress-write failures land here (never thrown into the run). */
  onError?: (err: unknown) => void;
  /** Injectable clock/timers for tests. */
  now?: () => number;
  /** Wall-clock date for entry timestamps (deps.now in work.ts tests). */
  dateNow?: () => Date;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export const DEFAULT_PUBLISH_FLOOR_MS = 20_000;

export class RunPublisher {
  private readonly o: Required<Pick<RunPublisherOptions, "floorMs" | "now">> & RunPublisherOptions;
  private chain: Promise<void> = Promise.resolve();
  private lastPublishAt = Number.NEGATIVE_INFINITY;
  private pendingPhase: { phase: string; detail?: string } | null = null;
  private publishedPhase: string | null = null;
  private timer: unknown = null;
  private terminal = false;

  constructor(options: RunPublisherOptions) {
    this.o = {
      floorMs: DEFAULT_PUBLISH_FLOOR_MS,
      now: Date.now,
      ...options,
    };
  }

  /** Immediate: the run exists. Entry when the type has work_log, else comment. */
  start(detail?: string): void {
    if (this.terminal) return;
    this.lastPublishAt = this.o.now();
    const marker: RunMarker = { runId: this.o.runId, event: "start" };
    if (detail) marker.detail = detail;
    if (this.o.hasWorkLog) this.enqueueEntry(marker);
    else this.enqueue(() => this.o.client.addComment(this.o.cardId, buildRunComment(marker)));
  }

  /**
   * Phase edge — coalesced (latest wins) and floored. Repeats of the already-
   * published phase are dropped. Without work_log phases are dropped entirely:
   * a comment per phase would spam the card's discussion.
   */
  phase(phase: string, detail?: string): void {
    if (this.terminal || !this.o.hasWorkLog) return;
    if (phase === this.publishedPhase && this.pendingPhase === null) return;
    this.pendingPhase = detail ? { phase, detail } : { phase };
    this.maybeFlushPhase();
  }

  /**
   * Terminal: cancels any pending phase, then (a) appends the close-out
   * work_log entry when the type has one, (b) always posts the marker
   * comment. Resolves once both writes settle, reporting which succeeded
   * (progress failures go to onError, never thrown).
   */
  finish(
    event: RunTerminalEvent,
    detail: string | undefined,
    commentBody?: string,
  ): Promise<{ entryOk: boolean; commentOk: boolean }> {
    if (this.terminal) return this.chain.then(() => ({ entryOk: false, commentOk: false }));
    this.terminal = true;
    this.clearTimer();
    this.pendingPhase = null;
    const marker: RunMarker = { runId: this.o.runId, event };
    if (detail) marker.detail = detail;
    const outcome = { entryOk: !this.o.hasWorkLog, commentOk: false };
    if (this.o.hasWorkLog) {
      this.enqueueEntry(marker, () => {
        outcome.entryOk = true;
      });
    }
    this.enqueue(async () => {
      // Cards UI/CLI render comments as plain text — the free text after the
      // marker is the primary reading surface. Always attach prose (caller
      // body, else detail, else a minimal terminal label).
      const prose =
        commentBody?.trim() ||
        detail?.trim() ||
        (event === "failed" ? "run failed" : "run completed");
      await this.o.client.addComment(this.o.cardId, buildRunComment(marker, prose));
      outcome.commentOk = true;
    });
    return this.chain.then(() => outcome);
  }

  /** Awaitable for tests / close-out. */
  settled(): Promise<void> {
    return this.chain;
  }

  private maybeFlushPhase(): void {
    if (this.timer !== null || this.terminal) return;
    const wait = this.lastPublishAt + this.o.floorMs - this.o.now();
    if (wait <= 0) {
      this.flushPhase();
      return;
    }
    const schedule = this.o.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.timer = schedule(() => {
      this.timer = null;
      this.flushPhase();
    }, wait);
    (this.timer as { unref?: () => void } | null)?.unref?.();
  }

  private flushPhase(): void {
    if (this.terminal || !this.pendingPhase) return;
    const { phase, detail } = this.pendingPhase;
    this.pendingPhase = null;
    if (phase === this.publishedPhase) return;
    this.publishedPhase = phase;
    this.lastPublishAt = this.o.now();
    const marker: RunMarker = { runId: this.o.runId, event: "phase", phase };
    if (detail) marker.detail = detail;
    this.enqueueEntry(marker);
  }

  private enqueueEntry(marker: RunMarker, onOk?: () => void): void {
    this.enqueue(async () => {
      const entry = buildWorkLogEntry({
        marker,
        actor: this.o.actor,
        commitHash: this.o.commitHash(),
        at: this.o.dateNow?.(),
      });
      // Fetch-then-append with a single conflict retry. No await gap between
      // the fetch and the append beyond the calls themselves.
      for (let attempt = 0; ; attempt++) {
        const card = await this.o.client.getCard(this.o.cardId);
        try {
          await this.o.client.appendEntry(this.o.cardId, "work_log", entry, card.version);
          onOk?.();
          return;
        } catch (err) {
          if (!isVersionConflict(err) || attempt >= 1) throw err;
        }
      }
    });
  }

  private enqueue(fn: () => Promise<unknown>): void {
    this.chain = this.chain
      .then(() => fn())
      .then(
        () => undefined,
        (err) => {
          this.o.onError?.(err);
        },
      );
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    const cancel = this.o.cancel ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    cancel(this.timer);
    this.timer = null;
  }
}
