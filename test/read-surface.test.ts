// Unit tests for the read surface: formatting helpers, short-id cache,
// not_connected error, config merge. Tools/command are exercised end-to-end
// via pi -e acceptance (pi runtime not unit-testable here).
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CardsError, type Card } from "../src/client.ts";
import { loadConfig } from "../src/config.ts";
import { cardDetail, cardRows, compactRow } from "../src/format.ts";
import { requireClient, SessionState, shortId } from "../src/session.ts";

const CARD: Card = {
  id: "card_0391870affcb460a8d252e928b635024",
  type_id: "programming-task",
  title: "Thin JS test harness",
  status: "todo",
  owner: "",
  tags: ["feature"],
  fields: { branch: "feat/harness", description: "line1\nline2" },
  links: [{ type_id: "depends-on", target: "card_fc89916f87be4907b219d3a0426411ed" }],
  comments: [
    { author: "jeremy", body: "first comment" },
    { author: "pi", body: "multi\nline\nbody" },
    { author: "foz", body: "third" },
    { author: "pi", body: "fourth" },
  ],
  version: 7,
};

test("shortId: leading-8 hex prefix after card_", () => {
  assert.equal(shortId(CARD.id), "0391870a");
  assert.equal(shortId("0391870a"), "0391870a"); // already short
});

test("compactRow format", () => {
  assert.equal(
    compactRow({ ...CARD, owner: "pi" }),
    "0391870a [todo] (pi) Thin JS test harness #feature",
  );
  assert.equal(compactRow({ ...CARD, tags: [] }), "0391870a [todo] (-) Thin JS test harness");
});

test("cardRows header + rows", () => {
  const text = cardRows([CARD, { ...CARD, id: "card_bbbbbbbbccccccccddddddddeeeeeeee", title: "second" }]);
  const lines = text.split("\n");
  assert.equal(lines[0], "2 card(s)");
  assert.equal(lines.length, 3);
  assert.match(lines[2], /^bbbbbbbb /);
});

test("cardDetail: fields wrap, links shorten targets, comments last-3", () => {
  const text = cardDetail(CARD);
  assert.match(text, /^#0391870a Thin JS test harness/m);
  assert.match(text, /version: 7/);
  assert.match(text, /branch: feat\/harness/);
  assert.match(text, /description: line1\n {4}line2/);
  assert.match(text, /- depends-on → fc89916f/);
  assert.match(text, /comments \(4, last 3\)/);
  assert.match(text, /- pi: multi/);
  assert.match(text, /- foz: third/);
  assert.doesNotMatch(text, /first comment/);
});

test("SessionState.refreshShortIds caches leading-8 → full id", () => {
  const s = new SessionState();
  s.refreshShortIds([CARD]);
  assert.equal(s.shortIds.get("0391870a"), CARD.id);
});

test("requireClient throws not_connected when unset", () => {
  const s = new SessionState();
  assert.throws(
    () => requireClient(s),
    (err: unknown) => {
      assert.ok(err instanceof CardsError);
      assert.equal((err as CardsError).code, "not_connected");
      return true;
    },
  );
});

test("config: project beats user; invalid JSON names the file", () => {
  const home = mkdtempSync(path.join(tmpdir(), "pi-cards-home-"));
  const proj = mkdtempSync(path.join(tmpdir(), "pi-cards-proj-"));
  const realHome = process.env.HOME;
  try {
    mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      path.join(home, ".pi", "agent", "cards.json"),
      '{"board":"engineering","actor":"user-cfg","url":"http://user:1"}',
    );
    mkdirSync(path.join(proj, ".pi"), { recursive: true });
    writeFileSync(path.join(proj, ".pi", "cards.json"), '{"actor":"proj-cfg"}');
    process.env.HOME = home;
    const cfg = loadConfig(proj);
    assert.equal(cfg.actor, "proj-cfg", "project wins over user");
    assert.equal(cfg.board, "engineering", "user key survives when project silent");
    assert.equal(cfg.url, "http://user:1");

    writeFileSync(path.join(proj, ".pi", "cards.json"), "{nope");
    assert.throws(() => loadConfig(proj), /invalid JSON.*cards\.json/);
  } finally {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});
