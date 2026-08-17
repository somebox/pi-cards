// P1.1/P1.5: marker grammar round-trips against the canonical fixtures.
// The fixtures are the cross-language contract — the Go inspector's fold
// tests consume the same files.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRunComment,
  buildWorkLogEntry,
  formatRunMarker,
  isRunId,
  mintRunId,
  parseRunMarker,
  type RunMarker,
} from "../src/run-log.ts";

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "run-log");
const markers = JSON.parse(readFileSync(path.join(fixturesDir, "markers.json"), "utf8")) as {
  cases: Array<{ name: string; line: string; parsed: RunMarker }>;
  nonMarkers: string[];
};

test("fixture cases: parse(line) === parsed and format(parsed) === line", () => {
  for (const c of markers.cases) {
    const parsed = parseRunMarker(c.line);
    assert.deepEqual(parsed, c.parsed, `parse: ${c.name}`);
    assert.equal(formatRunMarker(c.parsed), c.line, `format: ${c.name}`);
  }
});

test("non-markers parse to null", () => {
  for (const line of markers.nonMarkers) {
    assert.equal(parseRunMarker(line), null, `should not parse: ${line}`);
  }
});

test("marker is detected on the first line of a multi-line body only", () => {
  const c = buildRunComment(
    { runId: "pr_ly0abc12_deadbeef", event: "done", detail: "→ review" },
    "Longer prose.\n[pi-run pr_ly0abc12_deadbeef failed] decoy on a later line",
  );
  const parsed = parseRunMarker(c);
  assert.equal(parsed?.event, "done", "first line wins; later decoys ignored");
});

test("mintRunId produces valid, unique ids", () => {
  const a = mintRunId();
  const b = mintRunId();
  assert.ok(isRunId(a), a);
  assert.ok(isRunId(b), b);
  assert.notEqual(a, b);
});

test("buildWorkLogEntry fits the work_log item_fields contract exactly", () => {
  const entry = buildWorkLogEntry({
    marker: { runId: "pr_ly0abc12_deadbeef", event: "phase", phase: "editing" },
    actor: "pi",
    commitHash: "abc1234",
    at: new Date("2026-07-23T04:01:30.000Z"),
  });
  // Exactly the declared item_fields — cards rejects unknown keys strictly.
  assert.deepEqual(Object.keys(entry).sort(), ["author", "commit_hash", "notes", "timestamp"]);
  assert.equal(entry.author, "pi");
  assert.equal(entry.commit_hash, "abc1234");
  assert.equal(entry.timestamp, "2026-07-23T04:01:30.000Z");
  assert.equal(entry.notes, "[pi-run pr_ly0abc12_deadbeef phase=editing]");
});

test("worklog fixture sequence: every notes line carries a parseable marker", () => {
  const seq = JSON.parse(
    readFileSync(path.join(fixturesDir, "sequence-worklog.json"), "utf8"),
  ) as { workLogEntries: Array<{ notes: string }>; terminalComment: string; expectedTimeline: string[] };
  const timeline: string[] = [];
  for (const e of seq.workLogEntries) {
    const m = parseRunMarker(e.notes);
    assert.ok(m, `entry notes must parse: ${e.notes}`);
    timeline.push(m.event === "phase" ? `phase:${m.phase}` : m.event);
  }
  const terminal = parseRunMarker(seq.terminalComment);
  assert.ok(terminal);
  timeline.push(terminal.event);
  assert.deepEqual(timeline, seq.expectedTimeline);
});
