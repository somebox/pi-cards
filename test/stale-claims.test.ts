// P0.6: stale-claim detection is pure and release is explicit + audited.
import assert from "node:assert/strict";
import test from "node:test";

import { CardsError, type Card } from "../src/client.ts";
import { findStaleClaims, releaseStaleClaim } from "../src/work.ts";

function card(id: string, over: Partial<Card> = {}): Card {
  return {
    id,
    type_id: "programming-task",
    title: `t-${id.slice(5, 13)}`,
    status: "in_progress",
    owner: "pi",
    version: 3,
    fields: {},
    ...over,
  } as Card;
}

function fakeClient(claimed: Card[], opts: { releaseFails?: boolean } = {}) {
  const log: string[] = [];
  let version = 7;
  return {
    log,
    client: {
      mode: opts.releaseFails ? ("cli" as const) : ("http" as const),
      listCards: async (f: { status?: string; owner?: string }) => {
        log.push(`list:${f.status}:${f.owner}`);
        return claimed;
      },
      getCard: async (id: string) => {
        log.push(`get:${id}:v${version}`);
        return card(id, { version });
      },
      addComment: async (id: string, body: string) => {
        version += 1;
        log.push(`comment:${id}:${body}`);
        return {};
      },
      release: async (id: string, ver: number, status?: string) => {
        if (opts.releaseFails) {
          log.push(`release-fail:${id}`);
          throw new CardsError(
            "unsupported_backend",
            "release has no CLI verb",
          );
        }
        log.push(`release:${id}:v${ver}:${status}`);
        return card(id, { status: status ?? "todo", owner: undefined, version: ver + 1 });
      },
      updateCard: async (id: string, input: { status?: string }, ver: number) => {
        log.push(`patch:${id}:v${ver}:${input.status}`);
        version = ver + 1;
        return card(id, { status: input.status ?? "todo", version });
      },
    },
  };
}

test("findStaleClaims: only in_progress cards owned by the actor with no live runner", async () => {
  const a = card("card_aaaaaaaa000000000000000000000000");
  const b = card("card_bbbbbbbb000000000000000000000000");
  const { client, log } = fakeClient([a, b]);
  const stale = await findStaleClaims(client as never, "foz-pi", new Set([b.id]));
  assert.deepEqual(stale.map((c) => c.id), [a.id], "live-runner card excluded");
  assert.deepEqual(log, ["list:in_progress:foz-pi"], "uses resolved actor (incl. suffix)");
});

test("releaseStaleClaim: HTTP release clears owner", async () => {
  const a = card("card_aaaaaaaa000000000000000000000000");
  const { client, log } = fakeClient([a]);
  const r = await releaseStaleClaim(client as never, a);
  assert.equal(r.clearedOwner, true);
  assert.equal(r.statusOnly, false);
  assert.match(log[0]!, /^comment:card_aaaaaaaa.*Released stale claim/);
  assert.match(log[1]!, /^get:card_aaaaaaaa/);
  assert.match(log[2]!, /^release:card_aaaaaaaa.*:v8:todo$/);
});

test("releaseStaleClaim: CLI falls back to status→todo when release unsupported", async () => {
  const a = card("card_aaaaaaaa000000000000000000000000");
  const { client, log } = fakeClient([a], { releaseFails: true });
  const r = await releaseStaleClaim(client as never, a);
  assert.equal(r.clearedOwner, false);
  assert.equal(r.statusOnly, true);
  assert.equal(r.clearedOwner, false);
  assert.equal(r.statusOnly, true);
  assert.match(
    r.note ?? "",
    /CLI has no release verb; owner left set — \/cards connect \(HTTP\) for full recovery/,
    "CLI fallback exposes a precise 'incomplete recovery' note for the UI",
  );
  assert.ok(log.some((l) => l.startsWith("release-fail:")));
  assert.ok(log.some((l) => /^patch:card_aaaaaaaa.*:todo$/.test(l)));
  assert.ok(log.some((l) => /CLI has no release verb/.test(l)));
});
