// Tests for resolveSession (src/session.ts) — CLI-first backend resolution.
// Covers the three observable states: CLI default, explicit URL reachable,
// explicit URL unreachable (CLI fallback + fallbackReason for caller hint).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CardsError } from "../src/client.ts";
import { checkBacklogSnapshot, inspectWorkspaceResolution, resolveCardsBin } from "../src/resolve.ts";
import {
  formatSessionStatus,
  requireClient,
  resolveSession,
  SessionState,
} from "../src/session.ts";

/** Build a minimal .cards workspace with a definitions/workspace.json. */
function makeWorkspace(id: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-cards-resolve-"));
  mkdirSync(path.join(dir, "definitions"), { recursive: true });
  writeFileSync(
    path.join(dir, "definitions", "workspace.json"),
    JSON.stringify({ id, settings: { default_user: "tester" } }),
  );
  return dir;
}

test("resolveSession: CLI is the default when nothing is configured", async () => {
  const ws = makeWorkspace("ws-cli-default");
  try {
    const s = new SessionState();
    // Pass workspace explicitly so the resolver doesn't walk up and land in
    // ~/.cards (the test fixture IS the workspace dir).
    await resolveSession(s, ws, { workspace: ws });
    assert.equal(s.mode, "cli");
    assert.equal(s.workspaceDir, ws);
    // Actor comes from $CARDS_USER → $USER → workspace default_user. We don't
    // pin a value (test env varies); just assert it's non-empty so the chain
    // ran to completion.
    assert.ok(s.actor.length > 0, "actor resolves to a non-empty value");
    assert.equal(s.url, undefined);
    assert.equal(s.fallbackReason, undefined);
    assert.ok(s.client, "cli client must be set");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: explicit URL to a reachable server selects HTTP", async () => {
  const ws = makeWorkspace("ws-http-live");
  try {
    const def = await import("../src/resolve.ts").then((m) => m.readWorkspaceDef(ws));
    const fakeFetch = (async (url: string): Promise<Response> => {
      if (url.endsWith("/v1/workspace")) {
        return new Response(JSON.stringify({ workspace: { id: def.id } }), { status: 200 });
      }
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
    const s = new SessionState();
    await resolveSession(s, ws, { workspace: ws, url: "http://127.0.0.1:9999" }, { fetchFn: fakeFetch });
    assert.equal(s.mode, "http");
    assert.equal(s.url, "http://127.0.0.1:9999");
    assert.equal(s.fallbackReason, undefined, "no fallback when HTTP succeeds");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: explicit URL to an unreachable server falls back to CLI", async () => {
  const ws = makeWorkspace("ws-http-dead");
  try {
    // Default global fetch will throw TypeError "fetch failed" on ECONNREFUSED,
    // which is the exact scenario from the user's bug report.
    const s = new SessionState();
    await resolveSession(s, ws, { workspace: ws, url: "http://127.0.0.1:1" });
    assert.equal(s.mode, "cli", "must not throw — CLI is the fallback");
    assert.equal(s.url, undefined);
    assert.ok(s.fallbackReason, "fallbackReason must be set for the caller to inform the user");
    assert.equal(s.fallbackReason?.url, "http://127.0.0.1:1");
    assert.equal(s.fallbackReason?.workspace, ws);
    assert.match(s.fallbackReason?.reason ?? "", /fetch failed/);
    assert.ok(s.client, "cli client must still be set so commands keep working");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: workspace mismatch is surfaced instead of falling back", async () => {
  const ws = makeWorkspace("ws-expected");
  try {
    const s = new SessionState();
    const wrongWorkspaceFetch = (async () =>
      new Response(JSON.stringify({ workspace: { id: "ws-other" } }), { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(
      resolveSession(s, ws, { workspace: ws, url: "http://127.0.0.1:9999" }, { fetchFn: wrongWorkspaceFetch }),
      (err: unknown) => err instanceof CardsError && err.code === "workspace_mismatch",
    );
    assert.equal(s.mode, undefined);
    assert.equal(s.client, undefined);
    assert.equal(s.fallbackReason, undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: HTTP authorization errors are surfaced instead of falling back", async () => {
  const ws = makeWorkspace("ws-auth");
  try {
    const s = new SessionState();
    const unauthorizedFetch = (async () =>
      new Response(JSON.stringify({ error: "unauthorized", message: "Not allowed" }), { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(
      resolveSession(s, ws, { workspace: ws, url: "http://127.0.0.1:9999" }, { fetchFn: unauthorizedFetch }),
      (err: unknown) => err instanceof CardsError && err.httpStatus === 401,
    );
    assert.equal(s.mode, undefined);
    assert.equal(s.fallbackReason, undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: non-network fetch errors are surfaced instead of falling back", async () => {
  const ws = makeWorkspace("ws-invalid-url");
  try {
    const s = new SessionState();
    const invalidUrlFetch = (async () => { throw new TypeError("Invalid URL"); }) as unknown as typeof fetch;
    await assert.rejects(
      resolveSession(s, ws, { workspace: ws, url: "not a URL" }, { fetchFn: invalidUrlFetch }),
      /Invalid URL/,
    );
    assert.equal(s.mode, undefined);
    assert.equal(s.fallbackReason, undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: clearing fallbackReason on every call (no stale hint)", async () => {
  const ws = makeWorkspace("ws-clear");
  try {
    // First call: dead URL → fallbackReason populated.
    const s = new SessionState();
    await resolveSession(s, ws, { workspace: ws, url: "http://127.0.0.1:1" });
    assert.ok(s.fallbackReason, "first call sets fallbackReason");

    // Second call: no URL, default CLI — must reset fallbackReason so the
    // caller doesn't show a stale "server unreachable" notice.
    await resolveSession(s, ws, { workspace: ws });
    assert.equal(s.fallbackReason, undefined, "must be cleared on each call");
    assert.equal(s.mode, "cli");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: no silent auto-probe — CLI without any URL even when a server is reachable", async () => {
  // The old behaviour probed 127.0.0.1:8787 and silently picked HTTP. CLI-first
  // means that probe is gone: a session with no URL in config must always be
  // CLI, regardless of whether something happens to be answering at :8787.
  const ws = makeWorkspace("ws-no-autoprobe");
  try {
    const def = await import("../src/resolve.ts").then((m) => m.readWorkspaceDef(ws));
    // Pretend :8787 has a matching server. With auto-probe removed, this is
    // never consulted.
    const fakeFetch = (async (url: string): Promise<Response> => {
      if (url.endsWith("/v1/workspace")) {
        return new Response(JSON.stringify({ workspace: { id: def.id } }), { status: 200 });
      }
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
    const s = new SessionState();
    await resolveSession(s, ws, { workspace: ws }, { fetchFn: fakeFetch });
    assert.equal(s.mode, "cli", "no auto-probe — CLI is the default");
    assert.equal(s.url, undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveSession: missing workspace records lastResolution and enriches requireClient", async () => {
  const empty = mkdtempSync(path.join(tmpdir(), "pi-cards-empty-"));
  try {
    const s = new SessionState();
    await assert.rejects(
      resolveSession(s, empty, { workspace: path.join(empty, "missing") }),
      /no workspace definition/,
    );
    assert.equal(s.client, undefined);
    assert.equal(s.lastResolution?.ok, false);
    assert.equal(s.lastResolution?.errorCode, "no_workspace");
    assert.ok((s.lastResolution?.searched.length ?? 0) > 0);

    assert.throws(
      () => requireClient(s),
      (err: unknown) =>
        err instanceof CardsError &&
        err.code === "not_connected" &&
        err.message.includes("no cards workspace found") &&
        err.message.includes("cards init") &&
        err.message.includes("/cards connect"),
    );

    const status = formatSessionStatus(s);
    assert.match(status, /status: not_connected/);
    assert.match(status, /cards init/);
    assert.match(status, /\/cards connect/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("requireClient: fresh SessionState keeps default not_connected message", () => {
  const s = new SessionState();
  assert.throws(
    () => requireClient(s),
    (err: unknown) =>
      err instanceof CardsError &&
      err.code === "not_connected" &&
      err.message === "no cards backend resolved — run /cards connect first",
  );
});

test("resolveSession: workspaceOverride connects to an explicit workspace path", async () => {
  const empty = mkdtempSync(path.join(tmpdir(), "pi-cards-cwd-"));
  const ws = makeWorkspace("ws-override");
  try {
    const s = new SessionState();
    await resolveSession(s, empty, {}, { workspaceOverride: ws });
    assert.equal(s.mode, "cli");
    assert.equal(s.workspaceDir, ws);
    assert.equal(s.lastResolution?.ok, true);
    const status = formatSessionStatus(s);
    assert.match(status, /status: connected/);
    assert.match(status, new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resolveCardsBin: checks explicit → CARDS_BIN → PATH → ~/go/bin fallback → missing", () => {
  const fakeHome = "/fake/home";
  const goBin = path.resolve(fakeHome, "go", "bin", "cards");
  const pathBin = path.resolve("/usr/custom/bin", "cards");

  // 1. Explicit option wins
  const optRes = resolveCardsBin({
    bin: "/opt/my/cards",
    env: { PATH: "/usr/custom/bin", CARDS_BIN: "/env/cards" },
    homeDir: fakeHome,
    isExecutable: (p) => p === path.resolve("/opt/my/cards"),
  });
  assert.equal(optRes.found, true);
  assert.equal(optRes.source, "option");
  assert.equal(optRes.bin, path.resolve("/opt/my/cards"));

  // 2. PATH match
  const pathRes = resolveCardsBin({
    env: { PATH: "/usr/custom/bin" },
    homeDir: fakeHome,
    isExecutable: (p) => p === pathBin,
  });
  assert.equal(pathRes.found, true);
  assert.equal(pathRes.source, "path");
  assert.equal(pathRes.bin, "cards");
  assert.equal(pathRes.resolvedPath, pathBin);

  // 3. Fallback to ~/go/bin/cards when not on PATH
  const fbRes = resolveCardsBin({
    env: { PATH: "/usr/bin:/bin" },
    homeDir: fakeHome,
    isExecutable: (p) => p === goBin,
  });
  assert.equal(fbRes.found, true);
  assert.equal(fbRes.source, "fallback");
  assert.equal(fbRes.bin, goBin);

  // 4. Missing everywhere
  const missRes = resolveCardsBin({
    env: { PATH: "/usr/bin:/bin" },
    homeDir: fakeHome,
    isExecutable: () => false,
  });
  assert.equal(missRes.found, false);
  assert.equal(missRes.source, "missing");
  assert.ok(missRes.checked.includes(goBin));
});

test("inspectWorkspaceResolution: walks up for .cards and records searched locations", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-cards-walk-"));
  const dotCards = path.join(root, ".cards");
  const nested = path.join(root, "a", "b");
  mkdirSync(path.join(dotCards, "definitions"), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeFileSync(path.join(dotCards, "definitions", "workspace.json"), JSON.stringify({ id: "ws-walk" }));
  try {
    const res = inspectWorkspaceResolution({ startDir: nested, env: {} });
    assert.equal(res.exists, true);
    assert.equal(res.source, "dotcards");
    assert.equal(res.dir, dotCards);
    assert.ok(res.searched[0]?.includes(nested));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkBacklogSnapshot: detects non-empty backlog.jsonl and ignores missing/empty", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-cards-snap-"));
  try {
    assert.equal(checkBacklogSnapshot(dir), null);
    const file = path.join(dir, "backlog.jsonl");
    writeFileSync(file, "\n  \n");
    assert.equal(checkBacklogSnapshot(dir), null);
    writeFileSync(file, '{"type":"card"}\n{"type":"card"}\n');
    const snap = checkBacklogSnapshot(dir);
    assert.deepEqual(snap, { file, lines: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
