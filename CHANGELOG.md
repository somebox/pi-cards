# Changelog

## Unreleased

- **Close-out: per-type `work_log` detection**: `/cards work` used a
  board-wide `some(type has work_log)` flag, so cards whose type lacks
  the field (e.g. `research-goal`, which only has `sources`) still tried
  `append_entry(work_log)` and hard-failed close-out after a successful
  subagent run (`unknown_field`). Detection is now a `Set` of type ids;
  append failures are non-fatal so comment + transition still complete.
- **Live work activity + `/runners`**: card-work subagents now stream richer
  progress (tool starts/ends, turns, assistant text) into a multi-line widget
  above the editor and a one-line footer (`cards · #id phase 1m12s · bash`).
  New `/runners` overlay (alias `/cards-runners`): list active/recent runs,
  open detail, cancel (`x`/`X` all), pause/resume between tools
  (`p`, SIGSTOP/CONT),
  steer with a prompt (`s`) when the child is RPC-controllable. Subagents
  prefer `pi --mode rpc` (stdin abort/steer; stdin closed on settle) and fall
  back to print-json. Batch runs show `1/3` indices. Session shutdown cancels
  outstanding runners.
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
