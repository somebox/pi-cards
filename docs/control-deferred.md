# Deferred: run control over the board contract

**Status:** deferred by decision (2026-07-23) · revisit when a second
control surface actually needs it.

## Today

Cancel / pause / steer act on the live subagent through the in-process
registry (`/runners cancel|pause|resume|steer`): RPC stdin `abort`/`steer`
commands plus POSIX signals. Only the pi session that spawned a run can
control it. Observation is already board-backed (docs/run-log.md); control
is not.

## The deferred design (sketch, not a commitment)

Following the cards philosophy (events + external processes, no core
changes): a control *request* becomes a card write a runner subscribes to —
e.g. a comment convention `[pi-run <run_id> ctl cancel|steer] <payload>`,
consumed by the owning pi-cards process over its existing SSE client
(`src/sse.ts`) and acknowledged with a normal run-log marker. Then the web
UI, the Go inspector, and other sessions can request cancel/steer, and the
runner remains the single authority that applies it.

## Why deferred

- The blocking-loop fix already made local control reachable during runs —
  the immediate pain is gone.
- A comment-based control channel needs loop/spam/authority rules
  (who may cancel? what acknowledges a request? what if the runner is gone?)
  that deserve their own design pass, not a rider on the inspector work.

## Preconditions for picking it up

1. The run-log convention proves stable in dogfooding.
2. A real need: canceling from the web UI / inspector, or cross-session
   control (e.g. a scheduler session supervising runs it didn't spawn).
