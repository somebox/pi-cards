// Unit tests for writeHandlers: param mapping, auto-registration-once,
// take-next null retry, structured error passthrough (incl. release's
// unsupported_backend from the CLI backend).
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
import { SessionState } from "../src/session.ts";
import { writeHandlers } from "../src/tools-write.ts";

const CARD: Card = {
  id: "card_0391870affcb460a8d252e928b635024",
  type_id: "programming-task",
  title: "probe",
  status: "todo",
  fields: { branch: "feat/x", description: "d" },
  version: 1,
};

/** Records calls; configurable takeNext queue for the null-retry test. */
class FakeClient extends CardsClient {
  readonly mode = "cli" as const;
  calls: string[] = [];
  registered = 0;
  takeNextQueue: Array<Card | null> = [];
  conflictOnce = false;

  async workspace(): Promise<WorkspaceInfo> {
    return { workspace: { id: "demo" } };
  }
  async verifyWorkspace(): Promise<void> {}
  async listCards(_filter?: CardFilter): Promise<Card[]> {
    return [CARD];
  }
  async getCard(): Promise<Card> {
    return { ...CARD, version: 2 };
  }
  async createCard(input: CreateCardInput): Promise<Card> {
    this.calls.push(`create:${input.type_id}:${input.title}:${input.dry_run ? "dry" : "real"}`);
    return { ...CARD, title: input.title };
  }
  protected async updateCardOnce(
    _id: string,
    input: UpdateCardInput,
    version: number,
  ): Promise<Card> {
    this.calls.push(`update:v${version}`);
    if (this.conflictOnce) {
      this.conflictOnce = false;
      throw new CardsError("version_conflict", "Stale version; another mutation has occurred.");
    }
    return { ...CARD, title: input.title ?? CARD.title, version: version + 1 };
  }
  async addComment(id: string, body: string): Promise<unknown> {
    this.calls.push(`comment:${id}:${body.length}`);
    return {};
  }
  async appendEntry(id: string, field: string): Promise<unknown> {
    this.calls.push(`append:${id}:${field}`);
    return {};
  }
  async claim(id: string, version: number, status?: string): Promise<Card> {
    this.calls.push(`claim:${id}:v${version}:${status ?? ""}`);
    return { ...CARD, owner: "tester", status: status ?? CARD.status, version: version + 1 };
  }
  async release(): Promise<Card> {
    throw new CardsError(
      "unsupported_backend",
      'release has no CLI verb (use the HTTP backend: POST /v1/cards/:id/release); `cards patch --owner ""` does not clear ownership',
    );
  }
  async takeNext(input: TakeNextInput): Promise<Card | null> {
    this.calls.push(`takeNext:${input.assign_to}:${input.status ?? ""}`);
    return this.takeNextQueue.shift() ?? null;
  }
  async exportState(): Promise<void> {}
  async registerUser(id: string): Promise<void> {
    this.registered += 1;
    this.calls.push(`register:${id}`);
  }
}

function fakeSession(client: FakeClient): SessionState {
  const s = new SessionState();
  s.client = client;
  s.actor = "tester";
  s.workspaceDir = "/ws";
  return s;
}

test("create maps params incl. dry_run; actor registered once across writes", async () => {
  const client = new FakeClient();
  const s = fakeSession(client);
  const dry = await writeHandlers.create(s, { type_id: "programming-task", title: "a", dry_run: true });
  assert.match(dry.text, /^dry-run — would create:/);
  await writeHandlers.create(s, { type_id: "programming-task", title: "b" });
  assert.deepEqual(client.calls.filter((c) => c.startsWith("create:")), [
    "create:programming-task:a:dry",
    "create:programming-task:b:real",
  ]);
  assert.equal(client.registered, 1, "registerUser must fire exactly once per session");
});

test("update requires version and passes it through; conflict retry re-fetches", async () => {
  const client = new FakeClient();
  client.conflictOnce = true;
  const s = fakeSession(client);
  const out = await writeHandlers.update(s, { id: CARD.id, version: 1, title: "new title" });
  // First attempt v1 → conflict → re-GET (v2) → retry v2 → success v3.
  assert.deepEqual(client.calls.filter((c) => c.startsWith("update:")), ["update:v1", "update:v2"]);
  assert.equal(out.card?.version, 3);
  assert.match(out.text, /^updated:/);
});

test("comment/append/claim map to client with actor attribution", async () => {
  const client = new FakeClient();
  const s = fakeSession(client);
  await writeHandlers.comment(s, { id: CARD.id, body: "hello" });
  await writeHandlers.appendEntry(s, { id: CARD.id, field: "work_log", entry: { author: "tester" }, version: 2 });
  const claimed = await writeHandlers.claim(s, { id: CARD.id, version: 2, status: "in_progress" });
  assert.ok(client.calls.includes(`comment:${CARD.id}:5`));
  assert.ok(client.calls.includes(`append:${CARD.id}:work_log`));
  assert.match(claimed.text, /claimed by tester/);
  assert.equal(claimed.card?.status, "in_progress");
});

test("take_next: null → re-issue once → still null returns no-match text", async () => {
  const client = new FakeClient();
  const s = fakeSession(client);
  const out = await writeHandlers.takeNext(s, { status: "todo" });
  assert.equal(out.card, null);
  assert.match(out.text, /no matching unowned card/);
  const calls = client.calls.filter((c) => c.startsWith("takeNext:"));
  assert.equal(calls.length, 2, "must re-issue take-next exactly once (race vs empty)");
  assert.match(calls[0], /takeNext:tester:todo/);
});

test("take_next: null then card returns the card", async () => {
  const client = new FakeClient();
  client.takeNextQueue = [null, { ...CARD, owner: "tester" }];
  const s = fakeSession(client);
  const out = await writeHandlers.takeNext(s, {});
  assert.equal(out.card?.owner, "tester");
  assert.match(out.text, /took and claimed by tester/);
});

test("release surfaces the CLI unsupported_backend error verbatim", async () => {
  const client = new FakeClient();
  const s = fakeSession(client);
  await assert.rejects(
    () => writeHandlers.release(s, { id: CARD.id, version: 2 }),
    (err: unknown) => {
      assert.match((err as Error).message, /^unsupported_backend: /);
      assert.match((err as Error).message, /POST \/v1\/cards\/:id\/release/);
      return true;
    },
  );
});

test("structured validation error rethrown with valid options", async () => {
  const client = new FakeClient();
  client.createCard = async () => {
    throw new CardsError("validation_failed", 'field "kind" must be one of [feature bug design infra]', {
      field: "kind",
      validOptions: ["feature", "bug", "design", "infra"],
    });
  };
  const s = fakeSession(client);
  await assert.rejects(
    () => writeHandlers.create(s, { type_id: "programming-task", title: "x" }),
    (err: unknown) => {
      const msg = (err as Error).message;
      assert.match(msg, /^validation_failed: /);
      assert.match(msg, /\(field: kind\)/);
      assert.match(msg, /\[valid: \["feature","bug","design","infra"\]\]/);
      return true;
    },
  );
});
