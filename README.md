# pi-cards

Pi extension for the [Cards](https://github.com/somebox/cards) workspace system.
View the board in a pi session, use cards as context, and let agents claim and
run work against them.

Design notes:
[`docs/design/pi-extension.md`](https://github.com/somebox/cards/blob/main/docs/design/pi-extension.md)
in the cards repo.

## Install

```console
pi install git:github.com/somebox/pi-cards
```

Local checkout:

```console
pi install ~/src/pi-cards
```

## Features

| Surface | What it does |
|---|---|
| `/cards` | Interactive board (TUI) or text board (print/json/rpc) |
| `/cards show\|search\|use\|board\|connect\|status\|serve\|work\|export` | Detail, search, context, backend selection, diagnostics, local web UI, execution, git export |
| `/work` | Alias for `/cards work` |
| `/runners` | List and control this session’s card-work runs |
| Agent tools | `cards_status`, `cards_list`, `cards_get`, `cards_search`, create/update/comment/claim/release/take_next/work, plus typed `cards_create_<type>` / `cards_update_<type>` |
| Skill | Bundled `cards` skill (`skills/cards/SKILL.md`) for board review, triage, mutations, and setup diagnostics |
| `#short-id` | Mentions expand to `[#id "title"]` before the prompt is sent |

### Board keys (TUI)

| Key | Action |
|---|---|
| `h`/`l` · `j`/`k` | Lane · card |
| `enter` | Detail |
| `/` | Filter |
| `s` | Move status (`1–9` in the picker) |
| `o` | Set owner |
| `m` | Claim / release |
| `c` · `e` · `n` | Comment · edit description · new card |
| `w` | Work this card |
| `g` | Export board to git |
| `?` · `esc`/`q` | Help · quit |

## Backends

CLI is the default backend for agentic use; HTTP is opt-in (`/cards connect <url|path>`):

| | CLI (default) | HTTP (opt-in) |
|---|---|---|
| When | Default whenever a workspace resolves (and fallback if an explicit HTTP URL is unreachable) | `url` / `$CARDS_URL` / `/cards connect <url>` |
| Live refresh | manual (`r`); run `/cards serve` to open the browser UI | SSE + event-feed catch-up |
| Release | `cards release` when the binary supports it (cards ≥ `945fc20`); otherwise status-only fallback | `POST /v1/cards/{id}/release` |

**Workspace resolution:** config `workspace` → `$CARDS_WORKSPACE` → nearest
`.cards/` walking up → `$CARDS_HOME` / `~/.cards`. Run `/cards status` (or the
`cards_status` tool) to see what was checked and setup instructions if no
workspace is found.

**Binary resolution:** `$CARDS_BIN` → `cards` on `PATH` → `$GOPATH/bin/cards`,
`~/go/bin/cards`, `/opt/homebrew/bin/cards`, `/usr/local/bin/cards`,
`~/.local/bin/cards`.

**Actor:** config `actor` → `$CARDS_USER` → `$USER` → workspace `default_user`
(optional `actorSuffix`).

## Configuration

Project: `.pi/cards.json` · user: `~/.pi/agent/cards.json` (project wins).
See [`examples/cards.json`](examples/cards.json).

| Key | Default | Meaning |
|---|---|---|
| `workspace` | resolution chain | Workspace directory |
| `url` | `$CARDS_URL` (opt-in) | Use HTTP backend (falls back to CLI if unreachable) |
| `actor` / `actorSuffix` | resolution chain / `""` | Write identity |
| `board` | workspace default | Default board |
| `autoExport` | `"off"` | `"shutdown"` or `"idle"` git export |
| `worklogOnTurn` | `false` | Interim work_log notes while a card is claimed |
| `sync.markdown` | `true` | Also write `backlog.md` on export |
| `sync.markdownFile` | `"backlog.md"` | Markdown filename |
| `sync.markdownCommand` | — | Custom generator: `<cmd> <workspace> <out>` |
| `work.batchLimit` | `3` | Max cards per `/cards work --todo` |
| `work.autoDone` | `false` | Allow `review → done` when the card has an Acceptance section |
| `work.timeoutMs` | `1200000` (20m) | Subagent timeout (`0` = none) |
| `work.publishFloorMs` | `20000` (20s) | Min interval between non-terminal progress writes |

## Concurrency

Writes use an `Idempotency-Key`. Patches send the current card `version` and
retry once on `version_conflict` (re-fetch, same key). Create/update support
`dry_run`. Errors include the server `code`, `message`, and `valid_options`
when present.

## Working cards

```text
/cards work <id> [--force] [--keep]
/cards work --todo [--limit N] [--status S] [--yes] [--inspect]
/work --todo
```

| Flag | Meaning |
|---|---|
| `--force` | Take over another owner / re-run a terminal card |
| `--keep` | Keep the claim on failure |
| `--todo` | Drain a lane (default `todo`) |
| `--limit N` | Cap batch size (default `work.batchLimit`) |
| `--status S` | Lane to drain |
| `--yes` | Skip confirm outside the TUI (required for batches headless) |
| `--inspect` | Open the inspector after starting |

Behavior:

- **TUI:** command returns immediately; the run continues in the background.
  Watch with `/runners`. A second `/cards work` is refused while one is active.
- **Headless (print/json/rpc):** blocks until the run finishes.
- **Empty lane:** names board/status and points at `/cards`.
- **In flight:** multi-line widget + footer crumbs; progress is also written to
  the card (work_log markers + terminal comment) — see [docs/run-log.md](docs/run-log.md).
- **Finished:** transcript summary + toast; runs stay listed in `/runners` for
  the session.
- **Crashed session:** next start offers to release stranded `in_progress`
  claims with no live runner.

Close-out is owned by the orchestrator (claim → worklog → comment →
transition). The subagent is instructed not to mutate the card; timestamps
and commit hashes come from git/the clock at close-out.

### `/runners`

Runs in **this** pi process:

```text
/runners
/runners cancel <id|all>
/runners pause <id>
/runners resume <id>
/runners steer <id> <message>
```

Aliases: `/cards-runners`, `/cards-runner`.

### Inspector

Standalone Go TUI for live runs across processes, driven by the cards
HTTP/SSE contract:

```text
/cards work --inspect
pi-cards-inspector --url http://127.0.0.1:8787 [--board B] [--actor A] [--dump]
```

Built on demand into `~/.cache/pi-cards/inspector/` (needs Go ≥ 1.26). Without
Go, `--inspect` falls back to the text summary. History survives pi restarts
because the card is the source of truth, not the process.

Pause/cancel/steer stay local to the pi process for now
([docs/control-deferred.md](docs/control-deferred.md)).

### Subagent

Card work spawns `pi --mode rpc --no-session` (falls back to `--mode json -p`).
RPC supports abort and steer over stdin; pause uses `SIGSTOP`/`SIGCONT`. Default
timeout is 20 minutes (`work.timeoutMs`).

## Development

```console
npm install
npm run typecheck   # tsc --noEmit
npm test            # node --test
npm run test:go     # inspector unit tests
npm run test:e2e    # inspector + real cards serve (needs cards on PATH)
npm run test:all
```

Fixture workspace: `test/fixtures/workspace/` (definitions from the cards demo
workspace, seeded from `seed.jsonl`). Binary: `$CARDS_BIN` or `cards` on
`PATH`. Tests use Node’s type-stripping mode — erasable TypeScript only.
