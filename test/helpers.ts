// Test helpers: locate the cards binary and seed the fixture workspace.
// The fixture DB (work-cards.db) is gitignored — seed() recreates it from
// seed.jsonl via `cards import`.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const FIXTURE = path.resolve(here, "fixtures", "workspace");
export const SEED = path.join(FIXTURE, "seed.jsonl");

/** Path to the cards binary: CARDS_BIN env, else "cards" on PATH. */
export function cardsBin(): string {
  return process.env.CARDS_BIN ?? "cards";
}

/** Run the cards CLI with args, returning stdout. */
export function cards(args: string[]): string {
  return execFileSync(cardsBin(), args, { encoding: "utf8" });
}

/** (Re)seed the fixture workspace: fresh DB imported from seed.jsonl. */
export function seedFixture(): void {
  for (const suffix of ["", "-shm", "-wal", "-journal"]) {
    const db = path.join(FIXTURE, `work-cards.db${suffix}`);
    if (existsSync(db)) rmSync(db);
  }
  cards(["import", "--workspace", FIXTURE, "--in", SEED]);
}

/** List cards in the fixture workspace (serverless), one JSON object per line. */
export function listFixtureCards(): Array<Record<string, unknown>> {
  const out = cards(["--workspace", FIXTURE, "--jsonl", "list"]);
  return out
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
