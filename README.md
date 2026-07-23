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
- **`/runners`** — live inspector for card-work subagents (list, detail,
  cancel / pause / resume / steer). Also `/cards-runners`.
- **Tools for the agent**: `cards_list`, `cards_get`, `cards_search`,
  `cards_create`, `cards_update`, `cards_comment`, `cards_append_entry`,
  `cards_claim`, `cards_release`, `cards_take_next`, `cards_work`, plus typed
  `cards_create_<type>` / `cards_update_<type>` per card type in the
  workspace (enum fields validated client-side).
- **`#<short-id>` mentions** — autocomplete and expansion to
  `[#id "title"]` before the prompt is sent.

## Backends

The extension picks one backend per session (see `/cards connect`):

| | HTTP (preferred) | CLI (serverless) |
|---|---|---|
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
```

Feedback contract:

- **Cancel** the confirm dialog → explicit `work --todo cancelled` (not silence).
- **Empty lane** → warning naming the board/status and pointing at `/cards`.
- **In flight** → multi-line widget (`cards work · N running`) with per-card
  phase/tool crumbs + footer `cards · #id thinking 0m42s · bash`; open
  `/runners` for the interactive list (j/k, enter detail, x cancel, p pause,
  s steer).
- **Done / failed** → transcript summary plus a toast; widget clears after a
  short recent window; footer restores to the idle `cards · …` line. Failures
  keep the structured `code: message` form.

### `/runners` cheatsheet

```text
/runners                 # TUI overlay (or text dump outside TUI)
j/k  enter               # move / open detail
x / c                    # cancel selected
X                        # cancel all
p                        # pause / resume between tools (SIGSTOP)
s                        # steer prompt (RPC children only)
q / esc                  # close (detail → list → quit)
```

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
```

Tests use a fixture workspace under `test/fixtures/workspace/` (definitions
copied from the cards repo's demo workspace, seeded from `seed.jsonl`). The
`cards` binary is located via `CARDS_BIN` (default: `cards` on `PATH`).
Node's strip-only TS mode is a constraint: **erasable syntax only** (no
parameter properties, no enums) — pinned by an import-guard test.
