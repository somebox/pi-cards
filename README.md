# pi-cards

Pi agent extension for the [Cards](https://github.com/somebox/cards) workspace
system: view the board in a pi session, use cards as discussion context, and
let agents claim and execute cards — over the same versioned HTTP/CLI
contracts as every other Cards client.

Design spec:
[`docs/design/pi-extension.md`](https://github.com/somebox/cards/blob/main/docs/design/pi-extension.md).

## Install

```console
pi install git:github.com/somebox/pi-cards
```

For development, install from a local checkout:

```console
pi install ~/src/pi-cards
```

## What you get

- **`/cards`** — interactive board (TUI mode: lanes as tabs, full-width card
  list with short ids, `h/l/j/k` nav, `enter` detail, `/` filter, `s` status
  move through declared transitions (`1-9` in the picker), `o` owner,
  `m` claim/release, `c` comment, `n` new card, `e` edit description,
  `w` work a card, `g` export to git, `?` help, `esc`/`q` quit).
  In rpc/print/json modes, the same command prints a text board.
- **`/cards show|search|use|board|connect|work|export`** — card detail, FTS
  search, context injection, board switching, backend status/re-resolve,
  subagent execution, git persistence. **`/work`** is a short alias for
  `/cards work`.
- **`/runners`** — this session's card-work runs as compact text, plus
  control verbs (cancel / pause / resume / steer). Also `/cards-runners`.
  Rich live viewing is the standalone inspector (`/cards work --inspect`).
- **Tools for the agent**: `cards_list`, `cards_get`, `cards_search`,
  `cards_create`, `cards_update`, `cards_comment`, `cards_append_entry`,
  `cards_claim`, `cards_release`, `cards_take_next`, `cards_work`, plus typed
  `cards_create_<type>` / `cards_update_<type>` per card type in the
  workspace (enum fields validated client-side).
- **`#<short-id>` mentions** — autocomplete and expansion to
  `[#id "title"]` before the prompt is sent.

## Backends

The extension picks one backend per session (see `/cards connect`):
| Live board refresh | SSE with `Last-Event-ID` resume + paged `/v1/events` catch-up on (re)connect; `: dropped, reconnect` reconnects automatically | manual (`r` key) |
| When | `CARDS_URL`/config `url` set, or a matching server answers at `http://127.0.0.1:8787` | otherwise |
| Live board refresh | SSE with `Last-Event-ID` resume | manual (`r` key) |
| `cards_release` | works | `unsupported_backend` (no CLI verb) |

Workspace resolution: config `workspace` → `$CARDS_WORKSPACE` → nearest
`.cards/` walking up → `$CARDS_HOME`/`~/.cards`. Actor: config `actor` →
`$CARDS_USER` → `$USER` → workspace `default_user` (optional `actorSuffix`).

## Configuration

`.pi/cards.json` (project) and `~/.pi/agent/cards.json` (user); project wins.
See `examples/cards.json`.

| Key | Default | Meaning |
|---|---|---|
| `workspace` | resolution chain | Workspace dir (or project root containing `.cards/`) |
| `url` | `$CARDS_URL`, else probe :8787 | Force HTTP backend + base URL |
| `actor` / `actorSuffix` | chain / `""` | Write identity |
| `board` | workspace default | Board for `/cards` and tool defaults |
| `autoExport` | `"off"` | `"shutdown"` / `"idle"` git export cadence |
| `worklogOnTurn` | `false` | Interim work_log entries while a card is claimed |
| `sync.markdown` | `true` | Also write `backlog.md` (human-readable roadmap) on export |
| `sync.markdownFile` | `"backlog.md"` | Markdown artifact filename |
| `sync.markdownCommand` | — | Override generator: `<cmd> <workspace> <out>` runs instead; its output is committed |
| `work.batchLimit` | `3` | Max cards per `/cards work --todo` run |
| `work.autoDone` | `false` | Allow `review→done` when the card has an Acceptance section |
| `work.timeoutMs` | `1200000` (20m) | Kill a stuck subagent after N ms (`0` = no timeout) |
| `work.publishFloorMs` | `20000` (20s) | Min ms between non-terminal run-progress publishes to the card |

## Write honesty

Every mutation carries an `Idempotency-Key`; patches require the current
`version` and retry a `version_conflict` exactly once (re-GET, re-apply,
same key) before surfacing the structured error verbatim (including
`valid_options`). `dry_run` is supported on create/update.

## Design decisions

- **No loader tool / dynamic tool loading.** Typed tools are
  `2 × card types + 11` — small enough to keep always-registered. A
  search-tools loader would add a failure mode for no measurable prompt
  savings. Revisit if workspaces grow dozens of types.
- **Subagent = `pi --mode rpc --no-session` subprocess** (falls back to
  `--mode json -p`), isolated behind one `spawnSubagent()` function (spec
  open question #3). RPC gives the parent a stdin control channel (abort +
  steer); pause uses `SIGSTOP`/`SIGCONT`. The child inherits this extension's
  tools (globally installed, or via `-e` in dev). Default timeout is 20
  minutes (`work.timeoutMs`). Progress streams into a multi-line widget and
  the footer; open **`/runners`** to inspect or control live work.
- **Card bookkeeping is the orchestrator's job.** Subagent prompts forbid
  card mutations; claim/worklog/comment/transition happen only in the
  close-out path, with real git hashes and UTC timestamps.

## `/cards work` cheatsheet

```text
/cards work <id> [--force] [--keep]          # one card
/cards work --todo [--limit N] [--status S]  # drain a lane (confirm in TUI)
/work --todo                                 # alias
/cards work --todo --yes                     # required outside the TUI
/cards work --todo --inspect                 # start + open the runners view
```

Feedback contract:

- **Started** → in the TUI the command returns immediately (`… started —
  /runners to watch`); the run continues in the background so the editor and
  other commands stay usable. A second `/cards work` while one is running
  reports the active run instead of racing it. Headless modes (print/json)
  stay blocking.
- **Cancel** the confirm dialog → explicit `work --todo cancelled` (not silence).
- **Empty lane** → warning naming the board/status and pointing at `/cards`.
- **In flight** → multi-line widget (`cards work · N running`) with per-card
  phase/tool crumbs + footer `cards · #id thinking 0m42s · bash`; `/runners`
  lists this session's runs and accepts control verbs. The run also leaves a
  trail on the card itself — work_log entries + a terminal comment any board
  client can read; see [docs/run-log.md](docs/run-log.md).
- **Done / failed** → transcript summary plus a toast; finished runs stay
  listed in `/runners` for the rest of the session; footer restores to the
  idle `cards · …` line. Failures keep the structured `code: message` form.
- **Crashed session** → on next start, pi-cards detects claims stranded
  `in_progress` with no live runner and offers to release them back to todo.

### Observing runs

Two complementary surfaces, split by concern:

- **Stale claim recovery** → at session start, cards left in_progress with
  no live runner are offered for release. In HTTP mode the owner is
  cleared via `POST /v1/cards/{id}/release`. In CLI mode the session
  probes `cards --workspace <dir> release --help`; on a binary built
  from cards commit 945fc20 or later the owner is cleared in the same
  mutation (`cards release <id> --version N [--status S]`). On older
  binaries the card is moved to `todo` and the notify reports
  `recovery INCOMPLETE — owner still set; take-next will skip until
  /cards connect to HTTP` or until the binary is upgraded.
  until /cards connect to HTTP` (until the `cards release` verb lands in
  the cards CLI).
- **`/runners`** — compact text: what *this pi session* is running, plus
  control verbs over the local subagents:

  ```text
  /runners                     # list runs (this session)
  /runners cancel <id|all>     # cancel (RPC abort, then SIGTERM)
  /runners pause <id>          # SIGSTOP between tools
  /runners resume <id>         # SIGCONT
  /runners steer <id> <msg>    # steer an RPC child
  ```

- **The standalone inspector** (`inspector/`, Go + bubbletea) — rich live
  view of runs from *any* process, folded from the cards HTTP/SSE contract
  (work_log markers, comments, status transitions — see
  [docs/run-log.md](docs/run-log.md)). Open it with
  `/cards work --inspect` (tmux split / `$TERMINAL`, else it prints the
  command), or directly:

  ```text
  pi-cards-inspector --url http://127.0.0.1:8787 [--board B] [--actor A] [--dump]
  ```

  Built on demand (once per source change, cached under
  `~/.cache/pi-cards/inspector/`); needs a Go ≥ 1.26 toolchain — without
  one, `--inspect` degrades to the text summary and prints the build
  command. Run history survives pi restarts because the card, not the pi
  process, is the source of truth.

Control (cancel/pause/steer) is deliberately process-local for now; moving
it onto the board contract is a recorded follow-up
([docs/control-deferred.md](docs/control-deferred.md)).

## Dogfood transcript (verified 2026-07-18)

```console
$ pi -p "/cards work card_57901d57…"   # installed package, no -e
…
$ cards get card_57901d57… --json
owner: pi | status: review
worklog: pi · 4c2eac4770 · 2026-07-18T19:47:10.454Z
comment: pi : completed by pi (subagent run) / README.md | 80 ++++++++
```

A trivial probe card was claimed, worked by a subagent, and closed out
(work_log with real git hash + UTC timestamp, diff-stat comment,
`todo → review`) entirely by the extension itself.

## Development

```console
npm install
npm run typecheck   # tsc --noEmit
npm test            # node --test
npm run test:go     # inspector unit tests
npm run test:e2e    # inspector + real `cards serve` (needs `cards` on PATH)
npm run test:all    # typecheck + all of the above
```

Tests use a fixture workspace under `test/fixtures/workspace/` (definitions
copied from the cards repo's demo workspace, seeded from `seed.jsonl`). The
`cards` binary is located via `CARDS_BIN` (default: `cards` on `PATH`).
Node's strip-only TS mode is a constraint: **erasable syntax only** (no
parameter properties, no enums) — pinned by an import-guard test.
