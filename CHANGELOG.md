# Changelog

## Unreleased
- **CLI-first backend resolution + `/cards serve`** (fix for
  `Warning: cards: backend resolution failed (fetch failed)` on session
  start when `cfg.url` points to an unreachable server). The extension
  no longer auto-probes `127.0.0.1:8787`; CLI is the unconditional
  default for agentic use and works without any server. HTTP is opt-in:
  `cfg.url`, `$CARDS_URL`, or `/cards connect <url>`. When an explicit
  HTTP URL is set but the server is down, `resolveSession` falls back
  to CLI (never fails the session) and stashes the reason on
  `SessionState.fallbackReason`; both `session_start` and `/cards
  connect` now surface an **info** notification (not a warning) with a
  `/cards serve [port]` hint. New `/cards serve [port]` subcommand
  spawns `cards serve --workspace <dir> --port N` detached, briefly
  probes `/v1/workspace` to confirm it bound, and prints the URL. Port
  defaults to the port in the resolved URL (so a `cfg.url` pointing at
  `:9200` round-trips) then `cards serve`'s own default (8787). New
  `test/session.test.ts` covers the three observable states (CLI
  default, HTTP reachable, HTTP unreachable → CLI + `fallbackReason`)
  and asserts the silent auto-probe is gone. `src/session.ts`,
  `src/index.ts`, `src/command.ts`, `src/cli-capability.ts`.
- **SSE cursor preservation (cards c3d8546)**: ephemeral events that
- **CLI `cards release` probe + shim (cards 945fc20+)**: the stale-claim
  sweep now shells out to `cards release <id> --version N [--status S]`
  when the binary on PATH supports the verb, mirroring the HTTP
  `/v1/cards/{id}/release` contract. A one-shot probe on session start
  (`cards --workspace <dir> release --help` → exit 0) caches the
  verdict on `SessionState.releaseVerb`; the probe bypasses `defaultExec`
  so native `ENOENT` is preserved and "absent" (no binary on PATH) stays
  distinct from "unsupported" (older binary, command rejected).
  `unsupported` and `absent` keep the existing status-only fallback and
  the "INCOMPLETE / owner left set" warning; `supported` clears the
  owner in the same mutation. New `src/cli-capability.ts`; HTTP path
  unchanged.
  deliberately omit the SSE `id:` field (cards commit 7cd5bd1) no longer
  reset the listener's last durable cursor. `src/sse.ts` only advances
  `lastEventId` when a frame carries a non-empty id, so reconnects send
  the correct `Last-Event-ID` and catch-up is reliable.
- **Paged `/v1/events` catch-up**: the board component now pages
  `GET /v1/events?since=…&limit=…&board_id=…` from the durable cursor,
  opens SSE, then pages once more to close the feed↔live handoff race
  (`docs/events/integration.md:290-329`). The `deferCatchUp` and
  `initialSseCursor` seams in `BoardDeps` keep this out of unit tests.
  `: dropped, reconnect` comment lines are now ignored (regression test).
- **CLI stale-claim recovery is now flagged incomplete**: when the CLI
  backend has no `cards release` verb, the sweeper moves the card to
  `todo` and returns a `note` on `StaleReleaseResult` ("CLI has no
  release verb; owner left set — /cards connect (HTTP) for full
  recovery"). The session-start notify counts incomplete recoveries and
  tells the user the card is still owned and skipped by `take-next`
  until they switch to the HTTP backend. Tracking:
  `card_587b2bef…` in the cards board.
- **`runBatch` calls `take-next` once**: under the cards strict transition
  filter, `{card:null}` is a definitive result (empty lane OR no
  from-status can legally reach the target). The previous race-retry
  was both unnecessary and racy. Single attempt; the empty-lane stop
  reason still surfaces.
- **Per-type `work_log` publish audit**: confirmed `RunPublisher` already
  fetch-then-appends with one CAS retry, ignores `unknown_field`, and
  continues on transient publish failures (per-type `Set<type_id>`
  detection, no board-wide flag). No code change; documented for
  reviewers.

- **Non-blocking `/cards work` (TUI)**: the slash-command path starts the
  run/batch in the background and returns immediately — pi's input loop is
  no longer wedged for the duration of a batch (previously `/runners` and
  all other input silently queued until work finished). A single-flight
  guard keeps command/tool/board from racing parallel batches; headless
  modes stay blocking. `--inspect` opens the runners view on start.
- **Run state on the board (run-log convention)**: every run publishes a
  durable trail onto the card via the existing contract — a `[pi-run …]`
  marker grammar in work_log `notes` (start / coarse monotonic phases,
  throttled by `work.publishFloorMs`, default 20s) and a marker-led terminal
  comment. Single writer (`src/run-publisher.ts`), per-run serialization,
  version-conflict retry, publish failures contained (never fail the run).
  Spec: `docs/run-log.md`; canonical fixtures in `test/fixtures/run-log/`.
- **Standalone Go inspector (`inspector/`)**: bubbletea TUI + `--dump`
  headless mode. Trim-proof catch-up seeds from materialized cards
  (`GET /v1/cards` + comments), then follows SSE only as invalidate/re-seed
  (event log may be trimmed). Folds marker entries → marker comments → claim
  heuristics. Built on demand into `~/.cache/pi-cards/inspector/` (Go ≥ 1.26;
  graceful guidance without it). E2E smoke: `npm run test:e2e`.
- **`/runners` is now compact text + control verbs** (`cancel <id|all>`,
  `pause`, `resume`, `steer <id> <msg>`); the interactive overlay is gone —
  rich viewing belongs to the inspector. `cards-runner` (singular) is now a
  registered alias instead of silently falling through to the LLM as chat.
  Finished runs stay listed for the whole session (no more 60s vanish).
- **Stale-claim sweep**: on session start, cards left `in_progress`/owned by
  the resolved actor (incl. `actorSuffix`) with no live runner are offered
  for release. HTTP uses `POST …/release`; CLI falls back to status→`todo`
  (no release verb; owner may remain — message says so). Board-contract
  control stays deferred in `docs/control-deferred.md`.
- **pi typings bumped to 0.81.x** (was 0.80.10, running against pi 0.81.1).
- **Close-out: per-type `work_log` detection**: `/cards work` used a
  board-wide `some(type has work_log)` flag, so cards whose type lacks
  the field (e.g. `research-goal`, which only has `sources`) still tried
  `append_entry(work_log)` and hard-failed close-out after a successful
  subagent run (`unknown_field`). Detection is now a `Set` of type ids;
  append failures are non-fatal so comment + transition still complete.
- **Live work activity**: card-work subagents stream richer progress (tool
  starts/ends, turns, assistant text) into a multi-line widget above the
  editor and a one-line footer (`cards · #id phase 1m12s · bash`). Subagents
  prefer `pi --mode rpc` (stdin abort/steer; stdin closed on settle) and fall
  back to print-json only on genuine mode-unavailability. Batch runs show
  `1/3` indices. Session shutdown cancels outstanding runners.
- **`/cards work` feedback**: progress on every stage (list → confirm →
  claim → spawn → close-out) via footer status + throttled toasts; cancel
  and empty-lane paths speak instead of going silent; batch summary always
  includes counts + stop reason; backend throws become `RunResult.error`
  instead of leaking uncaught. Default subagent timeout 20m
  (`work.timeoutMs`). New `/work` alias for `/cards work`.
- **Interactive board TUI polish**: fixed washed-out colors caused by
  `truncateToWidth` injecting `\x1b[0m` into fields styled afterward; rows now
  show short ids; selected title is accented; footer/help list status /
  comment / edit / claim keys; `esc` quits (clears filter first); `ctrl+c`
  quits; status picker accepts `1-9`; card actions work from detail view;
  Kitty CSI-u printable input works in filter/owner prompts.

## 0.2.1 — 2026-07-19

- **Markdown artifact is now a summary, not a board copy**: one table per
  column (`Card | Type | Title | Owner | Tags | Summary`) — scannable on
  GitHub. Titles truncate at 60 chars, summaries take the first
  description line and truncate at a word boundary ≤100 chars (an
  878-char single-line description was previously dumped in full).

## 0.2.0 — 2026-07-19

- **Markdown roadmap artifact**: `/cards export` now also writes
  `backlog.md` next to `backlog.jsonl` — a human-readable board overview
  (per-board, per-column sections; short-id, title, type, owner, tags,
  first description line, ⛔ blocked markers; oldest-first ordering),
  committed in the same commit. Deterministic (snapshot-time header, no
  volatile timestamps). Config: `sync.markdown: false` disables;
  `sync.markdownCommand` overrides the generator entirely;
  `sync.markdownFile` renames the output.
- Snapshot parsing hardening: event lines (`card_created`/`card_deleted`)
  are no longer miscounted as cards.

## 0.1.0 — 2026-07-18

Initial release, built card-by-card via the pi-cards series on the cards
demo board (cards 1–8, spec `docs/design/pi-extension.md`).

- `/cards` command: interactive board (tab lanes, full-width list, SSE live
  refresh) + text board in non-TUI modes; `show`/`search`/`use`/`board`/
  `connect`/`work`/`export` subcommands.
- Read tools: `cards_list`, `cards_get`, `cards_search`.
- Write tools: `cards_create`, `cards_update`, `cards_comment`,
  `cards_append_entry`, `cards_claim`, `cards_release`, `cards_take_next` —
  idempotency keys, one conflict retry, `dry_run`, structured errors.
- Typed per-type tools: `cards_create_<type>` / `cards_update_<type>` with
  client-side enum validation. No loader tool (see README "Design
  decisions").
- Execution: `cards_work` + `/cards work [--todo]` — claim, subagent
  (`pi --mode json -p`), close-out (work_log with real git hash + UTC
  timestamp, diff-stat comment, review transition; failure releases).
- Git persistence: `/cards export` (board.sh or CLI export, commit on
  change only), `autoExport` hooks, `worklogOnTurn` interim notes.
- Context: `/cards use`, `cards-card` transcript renderer, `#<short-id>`
  autocomplete + mention expansion.
- Backends: HTTP (`CARDS_URL`/probe, SSE) + serverless CLI fallback
  (documented `unsupported_backend` for release).
