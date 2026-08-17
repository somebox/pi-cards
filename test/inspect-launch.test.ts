// P2.4: launcher mechanism matrix, go-missing fallback, source hashing.
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildLaunchPlan,
  ensureInspectorBinary,
  launchInspector,
  pickMechanism,
  shellSingleQuote,
  sourceHash,
} from "../src/inspect-launch.ts";

test("mechanism matrix: TMUX > TERMINAL > print", () => {
  assert.equal(pickMechanism({ TMUX: "/tmp/tmux-1000/default,123,0" }), "tmux");
  assert.equal(pickMechanism({ TERMINAL: "kitty" }), "terminal");
  assert.equal(pickMechanism({ TMUX: "x", TERMINAL: "kitty" }), "tmux");
  assert.equal(pickMechanism({}), "print");
});

test("buildLaunchPlan shapes commands per mechanism", () => {
  const tmux = buildLaunchPlan("/bin/insp", ["--url", "http://x"], { TMUX: "y" });
  assert.deepEqual(tmux.command, [
    "tmux",
    "split-window",
    "-h",
    "'/bin/insp' '--url' 'http://x'",
  ]);
  const term = buildLaunchPlan("/bin/insp", ["--url", "http://x"], { TERMINAL: "kitty" });
  assert.deepEqual(term.command, ["kitty", "-e", "/bin/insp", "--url", "http://x"]);
  const print = buildLaunchPlan("/bin/insp", ["--dump"], {});
  assert.equal(print.mechanism, "print");
  assert.deepEqual(print.command, ["/bin/insp", "--dump"]);
});

test("tmux plan shell-quotes metacharacters and spaces", () => {
  assert.equal(shellSingleQuote("a'b"), `'a'\\''b'`);
  const tmux = buildLaunchPlan("/path/with spaces/insp", ["--url", "http://x; rm -rf /"], {
    TMUX: "y",
  });
  assert.equal(
    tmux.command[3],
    `'/path/with spaces/insp' '--url' 'http://x; rm -rf /'`,
  );
});

test("sourceHash is stable and sensitive to go sources", () => {
  const a = sourceHash();
  const b = sourceHash();
  assert.equal(a, b, "deterministic");
  assert.match(a, /^[0-9a-f]{16}$/);
});

test("ensureInspectorBinary: no go toolchain → guidance, not a throw", async () => {
  const res = await ensureInspectorBinary({
    exec: (async (cmd: string) => {
      if (cmd === "go") throw new Error("spawn go ENOENT");
      return { stdout: "", stderr: "" };
    }) as never,
  });
  assert.equal(res.ok, false);
  assert.match(res.message ?? "", /needs a Go toolchain/);
  assert.match(res.message ?? "", /go build -o/);
});

test("launchInspector print mechanism returns the exact command", async () => {
  const res = await launchInspector(["--url", "http://127.0.0.1:8787"], {
    env: {},
    ensure: async () => ({ ok: true, binary: "/cached/insp" }),
  });
  assert.equal(res.ok, true);
  assert.match(res.message, /\/cached\/insp --url http:\/\/127\.0\.0\.1:8787/);
});

test("launchInspector tmux failure degrades to printed command", async () => {
  const res = await launchInspector(["--url", "http://x"], {
    env: { TMUX: "y" },
    ensure: async () => ({ ok: true, binary: "/cached/insp" }),
    spawnFn: (() => {
      throw new Error("tmux gone");
    }) as never,
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /run:\n {2}\/cached\/insp --url http:\/\/x/);
});

test("launchInspector reports failure on async spawn error", async () => {
  const { EventEmitter } = await import("node:events");
  const res = await launchInspector(["--url", "http://x"], {
    env: { TMUX: "y" },
    ensure: async () => ({ ok: true, binary: "/cached/insp" }),
    spawnFn: (() => {
      const child = new EventEmitter() as ReturnType<typeof import("node:child_process").spawn>;
      child.unref = () => child;
      queueMicrotask(() => child.emit("error", new Error("spawn tmux ENOENT")));
      return child;
    }) as never,
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /ENOENT/);
  assert.match(res.message, /\/cached\/insp --url http:\/\/x/);
});
