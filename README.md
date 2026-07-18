# pi-cards

Pi agent extension for the [Cards](https://github.com/somebox/cards) workspace
system: view the board in a pi session, use cards as discussion context, and
let agents claim and execute cards — over the same versioned HTTP/CLI
contracts as every other Cards client.

> Status: early development (P0 scaffold). Design spec:
> [`docs/design/pi-extension.md`](https://github.com/somebox/cards/blob/main/docs/design/pi-extension.md)
> in the cards repo.

## Install

```console
pi install git:github.com/somebox/pi-cards
```

For development, install from a local checkout:

```console
pi install ~/src/pi-cards
```

## Usage

- `/cards` — view the workspace board (stub for now; full surface lands per
  the design spec's phasing).

## Development

```console
npm install
npm run typecheck
npm test
```

Tests use a fixture workspace under `test/fixtures/workspace/` (definitions
copied from the cards repo's demo workspace, seeded from `seed.jsonl`). The
`cards` binary is located via `CARDS_BIN` (default: `cards` on `PATH`).
