// Card 1 acceptance: the fixture workspace seeds and lists ≥5 cards
// serverless via the real cards binary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { listFixtureCards, seedFixture } from "./helpers.ts";

test("fixture workspace seeds and lists cards serverless", () => {
  seedFixture();
  const cards = listFixtureCards();
  assert.ok(
    cards.length >= 5,
    `expected ≥5 cards after seeding, got ${cards.length}`,
  );
  assert.ok(cards.every((c) => typeof c.id === "string"));
});
