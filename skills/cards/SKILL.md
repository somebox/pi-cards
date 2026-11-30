---
name: cards
description: Work with a project's Cards board using the pi-cards tools: check workspace status, review and triage cards against repo state, create or update cards, claim and log work, or guide setup when no Cards workspace exists in the project.
---

# Cards

Use this skill when inspecting, reviewing, creating, updating, or executing tasks on a project's [Cards](https://github.com/somebox/cards) board.

## 1. Check Access First

Call `cards_list` (or `cards_status` if you are unsure whether this repo uses Cards).

- **Workspace resolution order:** `.pi/cards.json` / `~/.pi/agent/cards.json` `workspace` → `$CARDS_WORKSPACE` → nearest `.cards/` walking up from `cwd` → `$CARDS_HOME` / `~/.cards`.
- **Backend:** CLI-first via the `cards` binary (`$CARDS_BIN` → `PATH` → `~/go/bin/cards` / Homebrew). HTTP is only used when `url` / `$CARDS_URL` is configured or passed to `/cards connect <url>`.

### If `not_connected`

Call `cards_status` if you need the full report, then **stop searching**:

- Do **not** run `find` across `~`, probe `localhost:8787`, or inspect unrelated repos. `pi-cards` already checked `.cards/` walking up from `cwd` and `~/.cards`.
- Report clearly to the user:
  1. That no Cards workspace was found for this directory (and what paths were checked).
  2. Whether the `cards` CLI binary is installed.
  3. How to set up or connect, if they want one:
     - Install CLI (if missing): `go install github.com/somebox/cards/cmd/cards@latest`
     - Create a workspace in this repo: `cards init` (then `/cards connect`)
     - Connect to an existing workspace or server: `/cards connect <path|url>`

## 2. Reviewing & Triaging a Board

When asked to review the project's cards:

1. Call `cards_list` (unfiltered, with a high enough `limit`, e.g. `200`) to see every lane.
2. Call `cards_get` on cards in `in_progress`, `review`, or any card whose title is ambiguous.
3. Cross-check against the repo's ground truth (`git log`, branches, docs, roadmaps, recent reports) and classify:
   - **Up to date:** accurate scope, status matches reality.
   - **Outdated / already done:** work has landed in git or was superseded by a newer decision.
   - **Misprioritized / needs attention:** high-value work buried in backlog, stale `in_progress` claims, missing acceptance criteria, or wrong lane.
4. Present a concise summary with concrete proposed changes (close, re-prioritize, split, update) before mutating cards, unless the user asked you to apply updates directly.

## 3. Reading & Mutating Cards

- **Never guess ids, statuses, or versions.** Call `cards_list` to discover ids/statuses and `cards_get` to read the current `version` before any `cards_update` or `cards_append_entry`.
- **Creating cards (`cards_create`):** pass `dry_run: true` first when unsure of a type's required fields or valid options — the error response lists valid values.
- **Claiming & logging:** call `cards_claim` before starting work on a card, `cards_append_entry` (`work_log`) to record progress/commits, `cards_comment` for handoff notes, and `cards_release` if dropping a claim without finishing.
- **Executing cards:** use `cards_work` when asked to execute a card end-to-end; use `cards_take_next` + `cards_work` when asked to work the `todo` lane.
- **Browser UI:** if the user wants to view the board in a browser, suggest `/cards serve`.
