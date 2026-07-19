# Changelog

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
