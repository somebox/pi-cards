// P0.6: stale-claim detection is pure and release is explicit + audited.
// Cards c3d8546+ ships a `cards release` CLI verb; the release path now
// gates on a one-shot probe (SessionState.releaseVerb). HTTP still uses
// the existing POST /release route; CLI prefers the new `cards release`
// shim when supported and falls back to status-only patch otherwise.
import assert from "node:assert/strict";
import test from "node:test";

import { CardsError, type Card } from "../src/client.ts";
import { SessionState } from "../src/session.ts";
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

function fakeClient(
  claimed: Card[],
  opts: { releaseFails?: boolean; mode?: "http" | "cli" } = {},
) {
  const log: string[] = [];
  let version = 7;
  return {
    log,
    client: {
      mode: opts.mode ?? (opts.releaseFails ? ("cli" as const) : ("http" as const)),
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
  const { client, log } = fakeClient([a], { mode: "http" });
  const r = await releaseStaleClaim(client as never, a);
  assert.equal(r.clearedOwner, true);
  assert.equal(r.statusOnly, false);
  assert.match(log[0]!, /^comment:card_aaaaaaaa.*Released stale claim/);
  assert.match(log[1]!, /^get:card_aaaaaaaa/);
  assert.match(log[2]!, /^release:card_aaaaaaaa.*:v8:todo$/);
});

test("releaseStaleClaim: CLI falls back to status→todo when probe says 'unsupported'", async () => {
  const a = card("card_aaaaaaaa000000000000000000000000");
  const { client, log } = fakeClient([a], { mode: "cli" });
  // Simulate the session_start probe: `cards release --help` returned
  // non-zero (older binary on PATH), so the probe cached 'unsupported'.
  const s = new SessionState();
  s.releaseVerb = "unsupported";
  s.workspaceDir = "/ws";
  const r = await releaseStaleClaim(client as never, a, s, s.workspaceDir);
  assert.equal(r.clearedOwner, false);
  assert.equal(r.statusOnly, true);
  assert.match(
    r.note ?? "",
    /CLI has no release verb; owner left set — \/cards connect \(HTTP\) for full recovery/,
    "CLI fallback exposes a precise 'incomplete recovery' note for the UI",
  );
  // No client.release() call — the probe is the source of truth; we go
  // straight to the status-patch fallback. (HTTP path still uses it.)
  assert.ok(!log.some((l) => l.startsWith("release-fail:")), "no client.release() in CLI fallback");
  assert.ok(log.some((l) => /^patch:card_aaaaaaaa.*:todo$/.test(l)));
  assert.ok(log.some((l) => /CLI has no release verb/.test(l)));
});

test("releaseStaleClaim: CLI shells out to `cards release` when probe says 'supported'", async () => {
  // Probe says 'supported' → the function calls the cli-capability shim
  // (cards exec), bypassing client.release entirely.
  const a = card("card_aaaaaaaa000000000000000000000000");
  const { client, log } = fakeClient([a], { mode: "cli" });
  const s = new SessionState();
  s.releaseVerb = "supported";
  s.workspaceDir = "/ws";
  const cliModule = await import("../src/cli-capability.ts");
  const calls: string[][] = [];
  cliModule._internals.setExec(async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: "{}", stderr: "" };
  });
  try {
    const r = await releaseStaleClaim(client as never, a, s, s.workspaceDir);
    assert.equal(r.clearedOwner, true, "supported probe → owner cleared");
    assert.equal(r.statusOnly, false);
    assert.equal(r.note, undefined, "no INCOMPLETE note when supported");
    assert.equal(calls.length, 1, "one `cards release` exec call");
    assert.deepEqual(calls[0], [
      "cards",
      "--workspace",
      "/ws",
      "release",
      "card_aaaaaaaa000000000000000000000000",
      "--version",
      "8",
      "--status",
      "todo",
    ]);
    // The status-patch fallback must NOT have been used.
    assert.ok(
      !log.some((l) => /^patch:card_aaaaaaaa.*:todo$/.test(l)),
      "no status patch when release is supported",
    );
  } finally {
    cliModule._internals.resetExec();
  }
});

test("releaseStaleClaim: CLI 'absent' probe falls back like 'unsupported'", async () => {
  // 'absent' (binary not on PATH) shouldn't realistically occur in CLI mode
  // (resolveSession would have picked HTTP), but pin the safe behavior.
  const a = card("card_aaaaaaaa000000000000000000000000");
  const { client, log } = fakeClient([a], { mode: "cli" });
  const s = new SessionState();
  s.releaseVerb = "absent";
  s.workspaceDir = "/ws";
  const r = await releaseStaleClaim(client as never, a, s, s.workspaceDir);
  assert.equal(r.clearedOwner, false);
  assert.equal(r.statusOnly, true);
  assert.match(r.note ?? "", /owner left set/);
  assert.ok(log.some((l) => /^patch:card_aaaaaaaa.*:todo$/.test(l)));
});
