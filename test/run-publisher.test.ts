// P1.2: throttle floor, phase-spam collapse, terminal always flushes,
// per-run write serialization, and single conflict retry.
import assert from "node:assert/strict";
import test from "node:test";

import { CardsError, type Card } from "../src/client.ts";
import { RunPublisher } from "../src/run-publisher.ts";

const RUN = "pr_ly0abc12_deadbeef";
const CARD = "card_0123456789abcdef0123456789abcdef";

function fakeClock() {
  let t = 1_000_000;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  return {
    now: () => t,
    schedule: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.push({ at: t + ms, fn, id });
      return id;
    },
    cancel: (handle: unknown) => {
      const i = timers.findIndex((x) => x.id === handle);
      if (i !== -1) timers.splice(i, 1);
    },
    advance: async (ms: number) => {
      const target = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > target) break;
        t = next.at;
        timers.shift();
        next.fn();
        // let the publisher's promise chain progress
        await new Promise((r) => setImmediate(r));
      }
      t = target;
      await new Promise((r) => setImmediate(r));
    },
  };
}

function fakeClient(opts: { conflictOnAppend?: number } = {}) {
  const log: string[] = [];
  let version = 1;
  let conflictsLeft = opts.conflictOnAppend ?? 0;
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    log,
    maxInFlight: () => maxInFlight,
    client: {
      getCard: async (id: string) => {
        log.push(`get:v${version}`);
        return { id, version, status: "in_progress", fields: {} } as unknown as Card;
      },
      appendEntry: async (_id: string, field: string, entry: Record<string, unknown>, v: number) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setImmediate(r));
        inFlight -= 1;
        if (conflictsLeft > 0) {
          conflictsLeft -= 1;
          version += 1; // someone else bumped it
          log.push(`append-conflict:${field}:v${v}`);
          throw new CardsError("version_conflict", "stale version", { httpStatus: 409 });
        }
        version += 1;
        log.push(`append:${field}:v${v}:${String(entry.notes)}`);
        return {};
      },
      addComment: async (_id: string, body: string) => {
        log.push(`comment:${body.split("\n")[0]}`);
        return {};
      },
    },
  };
}

function makePublisher(fc: ReturnType<typeof fakeClient>, clock: ReturnType<typeof fakeClock>, over: Partial<ConstructorParameters<typeof RunPublisher>[0]> = {}) {
  return new RunPublisher({
    client: fc.client,
    cardId: CARD,
    runId: RUN,
    actor: "pi",
    hasWorkLog: true,
    commitHash: () => "abc1234",
    floorMs: 20_000,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    ...over,
  });
}

test("start publishes immediately; phase edges respect the floor and coalesce", async () => {
  const clock = fakeClock();
  const fc = fakeClient();
  const p = makePublisher(fc, clock);

  p.start("claimed");
  await p.settled();
  assert.equal(fc.log.filter((l) => l.startsWith("append:")).length, 1, "start entry out");

  // Phase spam inside the floor: only the LATEST phase survives, and only
  // after the floor elapses.
  p.phase("planning");
  p.phase("editing", "3 files");
  p.phase("testing", "go test ./...");
  await clock.advance(19_999);
  assert.equal(fc.log.filter((l) => l.includes("phase=")).length, 0, "floor not yet reached");
  await clock.advance(2);
  await p.settled();
  const phaseLines = fc.log.filter((l) => l.includes("phase="));
  assert.equal(phaseLines.length, 1, "coalesced to one publish");
  assert.match(phaseLines[0]!, /phase=testing/, "latest wins");
});

test("repeat of the published phase is dropped; new phase publishes after floor", async () => {
  const clock = fakeClock();
  const fc = fakeClient();
  const p = makePublisher(fc, clock);
  p.start();
  await clock.advance(20_001);
  p.phase("editing");
  await clock.advance(1);
  await p.settled();
  assert.equal(fc.log.filter((l) => l.includes("phase=editing")).length, 1);

  p.phase("editing"); // repeat → dropped
  await clock.advance(30_000);
  await p.settled();
  assert.equal(fc.log.filter((l) => l.includes("phase=")).length, 1, "no repeat publish");

  p.phase("testing");
  await clock.advance(20_001);
  await p.settled();
  assert.equal(fc.log.filter((l) => l.includes("phase=testing")).length, 1);
});

test("finish always flushes immediately, drops pending phase, and comments", async () => {
  const clock = fakeClock();
  const fc = fakeClient();
  const p = makePublisher(fc, clock);
  p.start();
  p.phase("editing"); // pending behind floor
  await p.finish("done", "→ review", "Summary prose.");
  const appends = fc.log.filter((l) => l.startsWith("append:"));
  assert.equal(appends.length, 2, "start + terminal entry; pending phase dropped");
  assert.match(appends[1]!, /done/, "terminal entry carries done marker");
  const comments = fc.log.filter((l) => l.startsWith("comment:"));
  assert.equal(comments.length, 1);
  assert.match(comments[0]!, /^comment:\[pi-run pr_.* done\] → review$/);

  // Post-terminal publishes are ignored.
  p.phase("testing");
  await clock.advance(60_000);
  assert.equal(fc.log.filter((l) => l.includes("phase=")).length, 0);
});

test("writes are serialized (never more than one append in flight)", async () => {
  const clock = fakeClock();
  const fc = fakeClient();
  const p = makePublisher(fc, clock, { floorMs: 0 });
  p.start();
  p.phase("planning");
  await clock.advance(1);
  p.phase("editing");
  await clock.advance(1);
  await p.finish("done", undefined);
  assert.equal(fc.maxInFlight(), 1, "per-run serialization holds");
});

test("version conflict on append: refetch once with same entry, then succeed", async () => {
  const clock = fakeClock();
  const fc = fakeClient({ conflictOnAppend: 1 });
  const p = makePublisher(fc, clock);
  p.start();
  await p.settled();
  const seq = fc.log.filter((l) => l.startsWith("get:") || l.startsWith("append"));
  assert.deepEqual(
    seq.map((l) => l.split(":").slice(0, 2).join(":")),
    ["get:v1", "append-conflict:work_log", "get:v2", "append:work_log"],
    "fetch → conflict → refetch → success",
  );
});

test("comment-only types: start/terminal as comments, phases dropped", async () => {
  const clock = fakeClock();
  const fc = fakeClient();
  const p = makePublisher(fc, clock, { hasWorkLog: false });
  p.start();
  p.phase("editing");
  await clock.advance(60_000);
  await p.finish("failed", "subagent aborted", "Cancelled from /runners.");
  const comments = fc.log.filter((l) => l.startsWith("comment:"));
  assert.equal(comments.length, 2, "start + terminal comments only");
  assert.equal(fc.log.filter((l) => l.startsWith("append")).length, 0, "no entries");
  assert.match(comments[1]!, /failed\] subagent aborted/);
});

test("finish without explicit body still posts human prose after the marker", async () => {
  const clock = fakeClock();
  const fc = fakeClient();
  const bodies: string[] = [];
  const p = makePublisher(fc, clock, {
    client: {
      ...fc.client,
      addComment: async (_id: string, body: string) => {
        bodies.push(body);
        return {};
      },
    },
  });
  p.start();
  await p.finish("done", "→ review");
  assert.equal(bodies.length, 1);
  assert.match(bodies[0]!, /^\[pi-run .* done\] → review\n\n→ review$/);
});

test("progress write failure is contained (onError), run chain continues", async () => {
  const clock = fakeClock();
  const errs: unknown[] = [];
  const fc = fakeClient();
  const failingClient = {
    ...fc.client,
    appendEntry: async () => {
      throw new CardsError("boom", "backend down");
    },
  };
  const p = makePublisher(fc, clock, { client: failingClient, onError: (e) => errs.push(e) });
  p.start();
  await p.settled();
  assert.equal(errs.length, 1, "failure surfaced to onError, not thrown");
  await p.finish("done", undefined, "still comments");
  assert.equal(fc.log.filter((l) => l.startsWith("comment:")).length, 1, "terminal comment still lands");
});
