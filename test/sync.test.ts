// exportBoard tests: real git in a temp repo, shim cards binary writing
// the export. Covers commit-on-change, no-op guard, board.sh preference.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { countCards, exportBoard } from "../src/sync.ts";
import { defaultExec } from "../src/work.ts";

function setupRepo(): { root: string; ws: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "pi-cards-repo-"));
  const ws = path.join(root, ".cards");
  mkdirSync(path.join(ws, "definitions"), { recursive: true });
  writeFileSync(path.join(ws, "definitions", "workspace.json"), '{"id":"sync-test"}');
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: root });
  process.env.GIT_AUTHOR_NAME = "t";
  process.env.GIT_AUTHOR_EMAIL = "t@t";
  process.env.GIT_COMMITTER_NAME = "t";
  process.env.GIT_COMMITTER_EMAIL = "t@t";
  return { root, ws, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function shimScript(out: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-cards-shim-"));
  const bin = path.join(dir, "cards");
  writeFileSync(
    bin,
    `#!/bin/bash
while [ $# -gt 0 ]; do
  if [ "$1" = "--out" ]; then printf '%s\\n' '{"type":"export"}' > "$2"
    printf '%s\\n' '{"data":{"id":"card_a"},"type":"card"}' '{"data":{"id":"card_b"},"type":"card"}' >> "$2"
  fi
  shift
done
`,
  );
  execFileSync("chmod", ["+x", bin]);
  void out;
  return bin;
}

test("countCards counts card records (and skips event lines)", () => {
  const jsonl = [
    '{"type":"export"}',
    '{"type":"user"}',
    '{"data":{"id":"card_1"},"type":"card"}',
    '{"data":{"id":9,"type":"card_deleted"},"type":"event"}',
    '{"data":{"id":"card_2"},"type":"card"}',
    '{"data":{"id":10,"type":"card_created","card":{"id":"card_9"}},"type":"event"}',
    "",
  ].join("\n");
  assert.equal(countCards(jsonl), 2);
});

test("exportBoard: commits when changed, no-ops when unchanged", async () => {
  const { root, ws, cleanup } = setupRepo();
  try {
    const bin = shimScript("");
    const first = await exportBoard({ workspaceDir: ws, bin, exec: defaultExec });
    assert.equal(first.via, "cli");
    assert.equal(first.committed, true);
    assert.equal(first.cards, 2);
    assert.match(first.message, /cards: board sync \(2 cards\) — committed/);
    const log = execFileSync("git", ["log", "--oneline"], { cwd: root, encoding: "utf8" });
    assert.match(log, /cards: board sync \(2 cards\)/);

    const second = await exportBoard({ workspaceDir: ws, bin, exec: defaultExec });
    assert.equal(second.changed, false);
    assert.equal(second.committed, false);
    assert.match(second.message, /board unchanged/);
  } finally {
    cleanup();
  }
});

test("exportBoard: prefers scripts/board.sh when the repo provides it", async () => {
  const { root, ws, cleanup } = setupRepo();
  try {
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    const marker = path.join(root, "board-sh-ran");
    writeFileSync(
      path.join(root, "scripts", "board.sh"),
      `#!/bin/bash\ntouch ${marker}\nprintf '%s\\n' '{"type":"export"}' '{"data":{"id":"card_a"},"type":"card"}' > "${path.join(ws, "backlog.jsonl")}"\n`,
    );
    execFileSync("chmod", ["+x", path.join(root, "scripts", "board.sh")]);
    const res = await exportBoard({ workspaceDir: ws, exec: defaultExec });
    assert.equal(res.via, "board.sh");
    assert.ok(existsSync(marker), "board.sh was executed");
    assert.equal(res.committed, true);
    assert.equal(res.cards, 1);
  } finally {
    cleanup();
  }
});

test("exportBoard: not a git repo → graceful message", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-cards-nogit-"));
  const res = await exportBoard({ workspaceDir: dir, exec: defaultExec });
  assert.equal(res.committed, false);
  assert.match(res.message, /not a git repo/);
  rmSync(dir, { recursive: true, force: true });
});
