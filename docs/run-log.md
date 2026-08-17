# The run-log convention

How pi-cards publishes subagent run progress **onto the card**, so any client
of the cards HTTP/SSE contract — the web UI, the CLI, the standalone
inspector — can observe runs live and after the fact. This is deliberately a
*convention over the existing contract*, not a cards-core feature: cards
stays a small kernel; runners are pi-cards' domain.

## Why

The in-process runner registry only ever answers "what is this pi process
doing right now". The moment the process exits (or you look from anywhere
else), that information is gone. The durable, shareable home for run state is
the card itself — exactly where claim, worklog, and close-out already live.

## What gets written

For every run (`/cards work`, `/work`, the `cards_work` tool, or the board
`w` key), the single writer is `src/run-publisher.ts`:

| Moment | Card types with `work_log` | Types without `work_log` |
|---|---|---|
| claim | `work_log` entry, marker in `notes` | comment (marker only) |
| coarse phase edge | `work_log` entry (throttled, floor `work.publishFloorMs`, default 20s) | *(dropped — comments would spam the discussion)* |
| terminal | `work_log` entry **and** a comment | comment |

Phases are coarse and monotonic — `planning → editing → testing →
summarizing` — mapped heuristically from subagent activity
(`coarseRunPhase` in `src/work.ts`). Never per-tool ticks.

Cards validates repeating entries **strictly** against the type's
`item_fields` (unknown keys are rejected), so entries carry exactly the
declared fields (`author`, `commit_hash`, `timestamp`, `notes`) and the
structured payload rides in `notes` as a marker line.

## The marker grammar

One line, machine-parseable, first line of `notes` or of a comment body:

```
[pi-run <run_id> <event>] <optional free text>
```

- `run_id`: `pr_<epoch36>_<hex8>` (minted at claim, `mintRunId()` in
  `src/run-log.ts`)
- `event`: `start` | `phase=<name>` | `done` | `failed`

Examples:

```
[pi-run pr_ly0abc12_deadbeef start] claimed by pi, batch 1/3
[pi-run pr_ly0abc12_deadbeef phase=testing] go test ./...
[pi-run pr_ly0abc12_deadbeef done] → review
[pi-run pr_ly0abc12_deadbeef failed] subagent timed out after 20m
```

### Compatibility (append-only)

`test/fixtures/run-log/` is the **authoritative, versioned contract** shared by
the TypeScript publisher tests, the Go inspector fold tests, and (downstream)
cards UI grouping. Rules:

1. Existing event tokens (`start`, `phase=<name>`, `done`, `failed`) are
   **frozen** — do not rename or remove them.
2. New event tokens are fine when introduced **additively** with fixture
   updates on both consumers.
3. Changing the fixtures *is* changing the grammar; both sides must land
   together.

### Terminal comments: marker + human prose

Cards UI and CLI render comments as plain text for the foreseeable future.
Terminal comments always lead with the marker line, then a blank line, then
a real human summary (diffstat, failure reason, subagent summary). The free
text after the marker is the **primary reading surface**, not a fallback —
machines fold the first line; humans read what follows.

## How observers reconstruct runs

No custom events exist (cards' event log is core-generated only, by design).
The writes above *automatically* emit `item_appended`, `comment_added`,
`owner_changed`, and `status_changed` events.

**Trim-proof catch-up** (required): the event log is coordination memory and
may be trimmed. The durable run trail is the materialized card. Observers:

1. Seed from `GET /v1/cards/:id` (or a filtered list with
   `?include=comments`) — fold `work_log` notes + comment bodies,
2. Take an event-head cursor (`GET /v1/events` → highest id),
3. Follow live: `GET /v1/events/stream?...` (SSE, `Last-Event-ID` resume) —
   on `item_appended` / `comment_added`, re-fetch that card and re-seed;
   `owner_changed` / `status_changed` may feed a legacy heuristic tier for
   pre-marker runs.

The standalone inspector (`inspector/`) implements exactly this shape.
Folding history from the events feed alone is incorrect once the log is
trimmed.

Failure containment: progress writes never break a run. A failed publish is
surfaced on the run result (`publish: …`) and in the pi footer, but the
subagent's outcome, transition, and release logic proceed regardless.

## Related

- `src/run-log.ts` — grammar, entry/comment builders (the contract surface)
- `src/run-publisher.ts` — throttling, per-run write serialization, conflict retry
- cards event contract: `docs/events/` in the cards repo
- cards philosophy: materialized card = durable work product; event log may trim
