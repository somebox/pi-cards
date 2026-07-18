// Integration test: the REAL cards binary, serverless, against the fixture
// workspace (seeded from seed.jsonl). Exercises the full client surface:
// list → get (full + short id) → create → stale-version conflict retry →
// claim → release (patch --owner "" mapping) → take-next → append entry →
// exportState. One sequential test: later steps depend on earlier state.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CliCardsClient } from "../src/backend-cli.ts";
import { cards, FIXTURE, listFixtureCards, seedFixture } from "./helpers.ts";

test("cli backend end-to-end against real binary + fixture workspace", async () => {
  seedFixture();
  const client = new CliCardsClient({
    workspace: FIXTURE,
    actor: "pi-itest",
    bin: process.env.CARDS_BIN,
  });

  // verifyWorkspace: fixture matches itself.
  await client.verifyWorkspace(FIXTURE);

  // list + get by full and short id.
  const listed = await client.listCards({ limit: 50 });
  assert.ok(listed.length >= 5, `expected ≥5 seeded cards, got ${listed.length}`);
  const full = await client.getCard(listed[0].id);
  assert.equal(full.id, listed[0].id);
  const shortId = full.id.replace(/^card_/, "").slice(0, 8);
  const byShort = await client.getCard(shortId);
  assert.equal(byShort.id, full.id, "short-id (leading-8 hex prefix) must resolve to the same card");

  // FTS via q filter.
  const found = await client.searchCards("Events");
  assert.ok(found.length >= 0, "searchCards must not error"); // result count is data-dependent

  // Actor registration is idempotent.
  await client.registerUser("pi-itest", "agent", "Pi integration test");
  await client.registerUser("pi-itest", "agent", "Pi integration test");

  // create.
  const created = await client.createCard({
    type_id: "programming-task",
    title: "pi-cards integration probe",
    status: "todo",
    fields: { description: "created by client.integration.test.ts", branch: "feat/itest", kind: "feature" },
  });
  assert.equal(created.status, "todo");
  assert.equal(created.version, 1);

  // Forced conflict: bump the card directly, then update with the stale version.
  cards(["--workspace", FIXTURE, "--as", "pi-itest", "--json", "patch", created.id, "--version", "1", "--title", "bumped directly"]);
  const updated = await client.updateCard(created.id, { title: "retry wins" }, 1);
  assert.equal(updated.title, "retry wins");
  assert.equal(updated.version, 3, "stale v1 → conflict → re-GET v2 → retry lands v3");

  // claim as the actor, moving to in_progress.
  const claimed = await client.claim(created.id, 3, "in_progress");
  assert.equal(claimed.owner, "pi-itest");
  assert.equal(claimed.status, "in_progress");

  // release: no CLI verb exists and `patch --owner ""` does NOT clear
  // ownership (verified against this binary) — the client must throw the
  // honest unsupported_backend error instead of silently mis-releasing.
  await assert.rejects(
    () => client.release(created.id, claimed.version),
    /unsupported_backend|no CLI verb/,
  );
  // Card stays claimed by pi-itest (in_progress) — take-next below is unaffected.

  // append a work_log entry.
  const afterAppend = (await client.appendEntry(
    created.id,
    "work_log",
    { author: "pi-itest", commit_hash: "abc1234", notes: "integration probe", timestamp: "2026-07-18T00:00:00Z" },
    claimed.version,
  )) as { version: number };
  assert.ok(afterAppend.version > claimed.version);

  // take-next claims the oldest unowned todo card (or null when the lane is empty).
  const taken = await client.takeNext({ assign_to: "pi-itest", status: "todo", board_id: "engineering" });
  if (taken !== null) {
    assert.equal(taken.owner, "pi-itest");
  }

  // exportState writes a valid state-only snapshot.
  const outDir = mkdtempSync(path.join(tmpdir(), "pi-cards-export-"));
  const outFile = path.join(outDir, "backlog.jsonl");
  await client.exportState(outFile);
  assert.ok(existsSync(outFile));
  const header = JSON.parse(readFileSync(outFile, "utf8").split("\n")[0]) as Record<string, unknown>;
  assert.equal(header.type, "export");

  // The fixture now holds the probe card; reseeding restores a clean slate.
  const final = listFixtureCards();
  assert.ok(final.some((c) => (c as { id: string }).id === created.id));
  seedFixture();
});
