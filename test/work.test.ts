// Unit tests for the execution flow: pure decisions + runCard/runBatch
// orchestration with injected fakes (no real subagent, no real backend).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CardsClient,
  CardsError,
  type Card,
  type CardFilter,
  type CreateCardInput,
  type TakeNextInput,
  type UpdateCardInput,
  type WorkspaceInfo,
} from "../src/client.ts";
import { withDefaults } from "../src/config.ts";
import { formatError } from "../src/format.ts";
import { runners } from "../src/runner-registry.ts";
import { SessionState } from "../src/session.ts";
import type { SubagentOptions, SubagentResult } from "../src/subagent.ts";
import {
  buildPrompt,
  closeoutDecision,
  hasAcceptanceCriteria,
  preflight,
  runBatch,
  runCard,
  type WorkDeps,
} from "../src/work.ts";
import { formatBatchSummary, runResultLine } from "../src/work-register.ts";

const TRANSITIONS = { backlog: ["todo"], todo: ["in_progress"], in_progress: ["review"], review: ["done", "in_progress"], done: [] };
const COLUMNS = ["backlog", "todo", "in_progress", "review", "done"];

function card(over: Partial<Card> = {}): Card {
  return {
    id: "card_0391870affcb460a8d252e928b635024",
    type_id: "programming-task",
    title: "Do the thing",
    status: "todo",
    owner: "",
    fields: { description: "desc\n\nAcceptance:\n- it works", branch: "feat/x" },
    links: [],
    comments: [],
    version: 1,
    ...over,
  };
}

class FakeClient extends CardsClient {
  readonly mode = "http" as const;
  state: Card;
  log: string[] = [];
  takeNextQueue: Array<Card | null> = [];
  listResult: Card[] = [];
  constructor(c: Card) {
    super();
    this.state = c;
  }
  private bump(patch: Partial<Card>): Card {
    this.state = { ...this.state, ...patch, version: this.state.version + 1 };
    return this.state;
  }
  async workspace(): Promise<WorkspaceInfo> {
    return {};
  }
  async verifyWorkspace(): Promise<void> {}
  async listCards(_f?: CardFilter): Promise<Card[]> {
    return this.listResult;
  }
  async getCard(): Promise<Card> {
    return this.state;
  }
  async createCard(): Promise<Card> {
    throw new Error("n/a");
  }
  protected async updateCardOnce(_id: string, input: UpdateCardInput): Promise<Card> {
    this.log.push(`update:${input.status ?? ""}`);
    return this.bump({ status: input.status ?? this.state.status });
  }
  async addComment(_id: string, body: string): Promise<unknown> {
    this.log.push(`comment:${body.split("\n")[0]}`);
    return {};
  }
  async appendEntry(_id: string, field: string, entry: Record<string, unknown>): Promise<unknown> {
    this.log.push(`append:${field}:${entry.author}:${entry.timestamp}`);
    return {};
  }
  async claim(_id: string, _v: number, status?: string): Promise<Card> {
    this.log.push(`claim:${status ?? ""}`);
    return this.bump({ owner: "pi", status: status ?? this.state.status });
  }
  async release(): Promise<Card> {
    this.log.push("release");
    return this.bump({ owner: "" });
  }
  async takeNext(_input: TakeNextInput): Promise<Card | null> {
    this.log.push("takeNext");
    const next = this.takeNextQueue.shift() ?? null;
    if (next) this.state = { ...next, owner: "pi", version: next.version + 1 };
    if (next) this.log.push(`takeNext:${next.id.slice(5, 13)}`);
    return next;
  }
  async exportState(): Promise<void> {}
  async registerUser(): Promise<void> {}
}

function deps(client: FakeClient, spawnResult: SubagentResult, cfg = withDefaults({})): WorkDeps {
  const session = new SessionState();
  session.client = client;
  session.actor = "pi";
  session.board = "engineering";
  return {
    session,
    client,
    cfg,
    cwd: "/repo",
    columns: COLUMNS,
    transitions: TRANSITIONS,
    workLogTypes: new Set(["programming-task"]),
    spawn: async (_opts: SubagentOptions) => spawnResult,
    exec: async (cmd: string, args: string[]) => {
      if (args[0] === "rev-parse") return { stdout: "abc1234\n", code: 0 };
      if (args[0] === "diff") return { stdout: " 1 file changed, 2 insertions(+)\n", code: 0 };
      return { stdout: "", code: 1 };
    },
    now: () => new Date("2026-07-18T16:00:00Z"),
  };
}

const SUCCESS: SubagentResult = { text: "implemented and tested", exitCode: 0, aborted: false };
const FAILURE: SubagentResult = { text: "", exitCode: 1, aborted: false, error: "pi exited 1" };

// ---------- pure decisions ----------

test("preflight: refuses other-owned and terminal cards; force overrides", () => {
  assert.match(preflight(card({ owner: "foz" }), "pi", {}) ?? "", /owned by foz/);
  assert.equal(preflight(card({ owner: "foz" }), "pi", { force: true }), null);
  assert.match(preflight(card({ status: "done" }), "pi", { terminalStatus: "done" }) ?? "", /already done/);
  assert.equal(preflight(card({ owner: "pi" }), "pi", { terminalStatus: "done" }), null);
});

test("closeoutDecision: success → review; autoDone requires acceptance; failure releases unless keep", () => {
  const c = card({ status: "in_progress" });
  assert.deepEqual(closeoutDecision(true, c, TRANSITIONS, withDefaults({})), { kind: "success", transition: "review", release: false });
  assert.deepEqual(
    closeoutDecision(true, card({ status: "review" }), TRANSITIONS, withDefaults({ work: { autoDone: true, batchLimit: 3 } })),
    { kind: "success", transition: "done", release: false },
    "autoDone + Acceptance: + done offered (from review) → done",
  );
  const noAcceptance = card({ status: "in_progress", fields: { description: "no criteria here" } });
  assert.deepEqual(
    closeoutDecision(true, noAcceptance, TRANSITIONS, withDefaults({ work: { autoDone: true, batchLimit: 3 } })),
    { kind: "success", transition: "review", release: false },
  );
  assert.deepEqual(closeoutDecision(false, c, TRANSITIONS, withDefaults({})), { kind: "failure", release: true });
  assert.deepEqual(closeoutDecision(false, c, TRANSITIONS, withDefaults({}), { keep: true }), { kind: "failure", release: false });
});

test("hasAcceptanceCriteria + buildPrompt sections", () => {
  assert.ok(hasAcceptanceCriteria("x\nAcceptance:\n- a"));
  assert.ok(!hasAcceptanceCriteria("nothing"));
  const c = card({
    links: [{ type_id: "depends-on", target: "card_fc89916f87be4907b219d3a0426411ed" }],
    comments: [{ author: "foz", body: "first line\nsecond" }],
  });
  const prompt = buildPrompt(c, new Map([["card_fc89916f87be4907b219d3a0426411ed", "Client card"]]));
  assert.match(prompt, /Card 0391870a \(programming-task\): Do the thing/);
  assert.match(prompt, /Acceptance:/);
  assert.match(prompt, /depends-on → Client card/);
  assert.match(prompt, /foz: first line/);
});

// ---------- orchestration ----------

test("runCard success: claim(in_progress) → start entry → terminal entry → comment → review", async () => {
  const client = new FakeClient(card());
  const r = await runCard(deps(client, SUCCESS), client.state.id);
  assert.equal(r.ok, true);
  assert.equal(r.transition, "review");
  assert.equal(r.workLogAppended, true);
  assert.equal(r.commentPosted, true);
  assert.deepEqual(client.log.slice(0, 1), ["claim:in_progress"]);
  // Run trail (P1): a start entry at claim and a terminal entry at closeout,
  // both marker-first in notes, both stamped with the injected UTC clock.
  const appends = client.log.filter((l) => l.startsWith("append:work_log:"));
  assert.equal(appends.length, 2, `start + terminal entries: ${appends.join(" | ")}`);
  for (const a of appends) {
    assert.ok(a.includes("pi:2026-07-18T16:00:00.000Z"), `UTC ISO timestamp: ${a}`);
  }
  const comment = client.log.find((l) => l.startsWith("comment:"));
  assert.match(comment ?? "", /^comment:\[pi-run pr_[0-9a-z]+_[0-9a-f]{8} done\]/, "marker-led comment");
  // Ordering: terminal comment lands before the review transition.
  assert.ok(
    client.log.findIndex((l) => l.startsWith("comment:")) < client.log.indexOf("update:review"),
    `comment precedes transition: ${client.log.join(" | ")}`,
  );
  assert.equal(client.state.owner, "pi");
});

test("runCard success on type without work_log: skip append, still comment + review", async () => {
  const research = card({
    id: "card_ded1a923e9d54aa691a76384f2693bf5",
    type_id: "research-goal",
    title: "Evaluate FTS5",
    fields: { hypothesis: "LIKE is enough", conclusion: "FTS5 chosen" },
  });
  const client = new FakeClient(research);
  const r = await runCard(deps(client, SUCCESS), client.state.id);
  assert.equal(r.ok, true);
  assert.equal(r.transition, "review");
  assert.equal(r.workLogAppended, false);
  assert.equal(r.commentPosted, true);
  assert.ok(!client.log.some((l) => l.startsWith("append:work_log:")), "no work_log append");
  assert.ok(client.log.includes("update:review"));
});

test("runCard: work_log append failure does not block comment + transition", async () => {
  const client = new FakeClient(card());
  client.appendEntry = async () => {
    throw new CardsError("unknown_field", "Unknown field for this card type", {
      field: "work_log",
    });
  };
  const r = await runCard(deps(client, SUCCESS), client.state.id);
  assert.equal(r.ok, true, "spawn succeeded — closeout continues");
  assert.equal(r.workLogAppended, false);
  assert.equal(r.commentPosted, true);
  assert.ok(client.log.includes("update:review"));
  assert.match(r.error ?? "", /work_log/);
});

test("runCard keeps runner active through closeout", async () => {
  const c = card({ id: "card_44444444444444444444444444444444" });
  const client = new FakeClient(c);
  let phaseAtComment: string | undefined;
  client.addComment = async () => {
    phaseAtComment = runners.getByCard(c.id)?.phase;
    return {};
  };
  const r = await runCard(deps(client, SUCCESS), c.id);
  assert.equal(r.ok, true);
  assert.equal(phaseAtComment, "closeout");
  assert.equal(runners.getByCard(c.id), undefined, "runner becomes terminal after closeout");
  assert.equal(runners.list().find((run) => run.cardId === c.id)?.phase, "done");
});

test("runCard contains comment failure: run still ok, publish error surfaced", async () => {
  // P1 single-writer contract: a bookkeeping write failing must not fail the
  // run (mirrors the work_log-append sibling test). The publish error is
  // surfaced on the result and commentPosted stays false.
  const c = card({ id: "card_55555555555555555555555555555555" });
  const client = new FakeClient(c);
  client.addComment = async () => {
    throw new Error("comment backend unavailable");
  };
  const r = await runCard(deps(client, SUCCESS), c.id);
  assert.equal(r.ok, true, "subagent succeeded; bookkeeping miss is contained");
  assert.equal(r.commentPosted, false);
  assert.equal(r.workLogAppended, true, "work_log trail still landed");
  assert.match(r.error ?? "", /publish:.*comment backend unavailable/);
  assert.ok(client.log.includes("update:review"), "transition still applies");
  assert.equal(runners.list().find((run) => run.cardId === c.id)?.phase, "done");
});

test("runCard releases a failed run when failure closeout throws", async () => {
  const c = card({ id: "card_66666666666666666666666666666666" });
  const client = new FakeClient(c);
  client.addComment = async () => {
    throw new Error("comment backend unavailable");
  };
  const r = await runCard(deps(client, FAILURE), c.id);
  assert.equal(r.ok, false);
  assert.equal(r.released, true);
  assert.ok(client.log.includes("release"));
  assert.match(r.error ?? "", /pi exited 1/);
  assert.match(r.error ?? "", /comment backend unavailable/);
});

test("runCard preserves the subagent error when release fails", async () => {
  const c = card({ id: "card_77777777777777777777777777777777" });
  const client = new FakeClient(c);
  client.release = async () => {
    throw new CardsError("unsupported_backend", "release is unavailable");
  };
  const r = await runCard(deps(client, FAILURE), c.id);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /pi exited 1/);
  assert.match(r.error ?? "", /release.*unsupported_backend/);
});

test("runCard failure: failure comment + release, no transition", async () => {
  const client = new FakeClient(card());
  const r = await runCard(deps(client, FAILURE), client.state.id);
  assert.equal(r.ok, false);
  assert.equal(r.transition, undefined);
  assert.equal(r.released, true);
  assert.ok(
    client.log.some((l) => /^comment:\[pi-run pr_[0-9a-z]+_[0-9a-f]{8} failed\]/.test(l)),
    `failure comment is marker-led: ${client.log.filter((l) => l.startsWith("comment:")).join(" | ")}`,
  );
  assert.ok(!client.log.includes("update:review"));
});

test("runCard preflight refuses other-owned without force", async () => {
  const client = new FakeClient(card({ owner: "foz" }));
  const r = await runCard(deps(client, SUCCESS), client.state.id);
  assert.equal(r.ok, false);
  assert.equal(r.stage, "preflight");
  assert.match(r.error ?? "", /owned by foz/);
  assert.equal(client.log.length, 0, "no side effects on refusal");
});

test("runBatch: limit + failure stop + handoff comment", async () => {
  const c1 = card({ id: "card_11111111111111111111111111111111", title: "one" });
  const c2 = card({ id: "card_22222222222222222222222222222222", title: "two" });
  const client = new FakeClient(c1);
  client.takeNextQueue = [c1, c2];
  client.listResult = [card({ id: "card_33333333333333333333333333333333", owner: "" })];
  // First run succeeds (takeNext sets state to c1), second fails.
  let call = 0;
  const d = deps(client, SUCCESS);
  d.spawn = async () => (call++ === 0 ? SUCCESS : FAILURE);
  const { ran, stoppedReason } = await runBatch(d, { status: "todo", limit: 3 });
  assert.equal(ran.length, 2);
  assert.equal(ran[0].ok, true);
  assert.equal(ran[1].ok, false);
  assert.match(stoppedReason, /stopped:/);
  assert.ok(
    client.log.some((l) => l.startsWith("comment:not started in this batch")),
    "handoff comment on the next unstarted card",
  );
});

test("runBatch: empty lane stops cleanly with a single take-next call", async () => {
  // cards c3d8546: {card:null} is a definitive result (empty lane OR
  // no type can legally reach the target — service.go:1500-1530).
  // Re-issuing was a race-vs-empty guess that the new strict transition
  // filter breaks; one call is enough.
  const client = new FakeClient(card());
  client.takeNextQueue = [null];
  const { ran, stoppedReason } = await runBatch(deps(client, SUCCESS), { status: "todo", limit: 3 });
  assert.equal(ran.length, 0);
  assert.match(stoppedReason, /lane "todo" is empty/);
  assert.equal(
    client.log.filter((l) => l === "takeNext").length,
    1,
    "no race-retry; {card:null} is authoritative",
  );
});

test("runBatch: empty-after-some keeps the after-N wording", async () => {
  const c1 = card({ id: "card_11111111111111111111111111111111", title: "one" });
  const client = new FakeClient(c1);
  client.takeNextQueue = [c1, null, null];
  const { ran, stoppedReason } = await runBatch(deps(client, SUCCESS), { status: "todo", limit: 3 });
  assert.equal(ran.length, 1);
  assert.match(stoppedReason, /empty after 1 card/);
});

test("runCard: backend throw becomes RunResult error (no throw)", async () => {
  const client = new FakeClient(card());
  client.getCard = async () => {
    throw new Error("ECONNREFUSED 127.0.0.1:8787");
  };
  const r = await runCard(deps(client, SUCCESS), "card_0391870affcb460a8d252e928b635024");
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /ECONNREFUSED/);
});

test("runCard: progress callbacks fire at claim and spawn", async () => {
  const client = new FakeClient(card());
  const msgs: string[] = [];
  const d = deps(client, SUCCESS);
  d.onUpdate = (m) => msgs.push(m);
  await runCard(d, client.state.id);
  assert.ok(msgs.some((m) => /claiming|loading/.test(m)), `got: ${msgs.join(" | ")}`);
  assert.ok(msgs.some((m) => /spawning subagent|working/.test(m)), `got: ${msgs.join(" | ")}`);
});

test("runCard forwards parent cancellation signal to the spawner", async () => {
  const client = new FakeClient(card());
  const controller = new AbortController();
  const d = deps(client, SUCCESS);
  let received: AbortSignal | undefined;
  d.spawn = async (opts) => {
    received = opts.signal;
    return SUCCESS;
  };
  await runCard(d, client.state.id, { signal: controller.signal });
  assert.equal(received, controller.signal);
});

// ---- work-register presentation helpers ----

test("runResultLine includes title + stage on failure", () => {
  const line = runResultLine({
    ok: false,
    stage: "preflight",
    cardId: "card_0391870affcb460a8d252e928b635024",
    title: "Do the thing",
    workLogAppended: false,
    commentPosted: false,
    released: false,
    error: "owned by foz (use force to take over)",
  });
  assert.match(line, /✗/);
  assert.match(line, /0391870a/);
  assert.match(line, /Do the thing/);
  assert.match(line, /@preflight/);
  assert.match(line, /owned by foz/);
});

test("formatBatchSummary headers counts and always ends with stop reason", () => {
  const text = formatBatchSummary(
    [
      {
        ok: true,
        stage: "done",
        cardId: "card_11111111111111111111111111111111",
        title: "one",
        transition: "review",
        workLogAppended: true,
        commentPosted: true,
        released: false,
      },
    ],
    'lane "todo" empty after 1 card(s)',
  );
  assert.match(text, /batch: 1 ok, 0 failed/);
  assert.match(text, /lane "todo" empty/);
});

test("formatError keeps CardsError structure for recovery", () => {
  const err = new CardsError("validation_failed", "bad status", {
    field: "status",
    validOptions: ["todo", "done"],
  });
  assert.equal(
    formatError(err),
    'validation_failed: bad status (field: status) [valid: ["todo","done"]]',
  );
  assert.equal(formatError(new Error("boom")), "boom");
  assert.equal(formatError("raw"), "raw");
});
