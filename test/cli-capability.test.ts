// CLI capability probe (cards c3d8546+): probeReleaseVerb classifies the
// `cards` binary on PATH into supported / unsupported / absent, preserving
// the native ENOENT signal that defaultExec would normalize away.
import assert from "node:assert/strict";
import test from "node:test";
import { probeReleaseVerb, execReleaseViaCli, _internals } from "../src/cli-capability.ts";
import { CardsError } from "../src/client.ts";

type ExecFn = (
  cmd: string,
  args: string[],
  opts: { encoding: "utf8" },
) => Promise<{ stdout: string; stderr: string }>;

function fakeExec(
  fn: (cmd: string, args: string[], opts: { encoding: "utf8" }) => Promise<{ stdout: string; stderr: string }>,
): void {
  _internals.setExec(fn);
}

test("probeReleaseVerb: 'supported' when `release --help` exits 0 (cards 945fc20+)", async () => {
  fakeExec(async () => ({ stdout: "flags: ...", stderr: "" }));
  try {
    const r = await probeReleaseVerb("/ws");
    assert.equal(r, "supported");
  } finally {
    _internals.resetExec();
  }
});

test("probeReleaseVerb: 'unsupported' when binary exits non-zero on `release --help`", async () => {
  // cards older than 945fc20 prints "unknown command 'release'" and
  // exits non-zero. The probe should classify that as unsupported.
  fakeExec(async () => {
    const e = new Error("Command failed: cards --workspace /ws release --help") as Error & {
      stderr?: string;
      code?: number;
    };
    e.stderr = "cards: unknown command \"release\"\n";
    e.code = 1;
    throw e;
  });
  try {
    const r = await probeReleaseVerb("/ws");
    assert.equal(r, "unsupported");
  } finally {
    _internals.resetExec();
  }
});

test("probeReleaseVerb: 'absent' when binary is missing (ENOENT preserved)", async () => {
  // Critical: this is the reason the probe doesn't go through defaultExec.
  // defaultExec would normalize ENOENT into {code: 1}, collapsing absent
  // and unsupported into one bucket.
  fakeExec(async () => {
    const e = new Error("spawn cards ENOENT") as NodeJS.ErrnoException;
    e.code = "ENOENT";
    throw e;
  });
  try {
    const r = await probeReleaseVerb("/ws");
    assert.equal(r, "absent");
  } finally {
    _internals.resetExec();
  }
});

test("probeReleaseVerb: passes --workspace, release, --help in that order", async () => {
  const seen: string[][] = [];
  fakeExec(async (_cmd, args) => {
    seen.push(args);
    return { stdout: "", stderr: "" };
  });
  try {
    await probeReleaseVerb("/ws");
    assert.deepEqual(seen, [["--workspace", "/ws", "release", "--help"]]);
  } finally {
    _internals.resetExec();
  }
});

test("execReleaseViaCli: success returns true and passes the right argv", async () => {
  const seen: string[][] = [];
  fakeExec(async (_cmd, args) => {
    seen.push(args);
    return { stdout: "{}", stderr: "" };
  });
  try {
    const ok = await execReleaseViaCli("/ws", "card_aaa", 3, "todo");
    assert.equal(ok, true);
    assert.deepEqual(seen, [
      ["--workspace", "/ws", "release", "card_aaa", "--version", "3", "--status", "todo"],
    ]);
  } finally {
    _internals.resetExec();
  }
});

test("execReleaseViaCli: structured CLI error surfaces as CardsError", async () => {
  // cards CLI emits "cards: <code>: <message>" on stderr for known errors
  // (e.g. version_conflict). The exec shim parses that into a CardsError
  // so the caller handles it the same way as the HTTP backend.
  fakeExec(async () => {
    const e = new Error("Command failed") as Error & { stderr?: string; code?: number };
    e.stderr = "cards: version_conflict: stale version\n";
    e.code = 1;
    throw e;
  });
  try {
    await assert.rejects(
      () => execReleaseViaCli("/ws", "card_aaa", 3, "todo"),
      (err: unknown) =>
        err instanceof CardsError && err.code === "version_conflict" && /stale version/.test(err.message),
    );
  } finally {
    _internals.resetExec();
  }
});

test("execReleaseViaCli: no stderr (e.g. spawn failure) returns false (fall through)", async () => {
  fakeExec(async () => {
    const e = new Error("spawn cards ENOENT") as NodeJS.ErrnoException;
    e.code = "ENOENT";
    throw e;
  });
  try {
    const ok = await execReleaseViaCli("/ws", "card_aaa", 3, "todo");
    assert.equal(ok, false, "no stderr → fall through to status-patch fallback");
  } finally {
    _internals.resetExec();
  }
});

test("execReleaseViaCli: status is optional", async () => {
  const seen: string[][] = [];
  fakeExec(async (_cmd, args) => {
    seen.push(args);
    return { stdout: "", stderr: "" };
  });
  try {
    await execReleaseViaCli("/ws", "card_aaa", 3);
    assert.deepEqual(seen, [["--workspace", "/ws", "release", "card_aaa", "--version", "3"]]);
  } finally {
    _internals.resetExec();
  }
});
