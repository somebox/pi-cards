// Typed-tools tests: schema generation (enum options, required vs optional,
// repeating excluded), param splitting, registration count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import {
  registerTypedTools,
  sanitizeToolPart,
  splitTypedParams,
  typedToolSchemas,
  type CardTypeDef,
} from "../src/tools-typed.ts";

const PROGRAMMING: CardTypeDef = {
  id: "programming-task",
  name: "Programming Task",
  fields: [
    { id: "description", type: "text", required: true },
    { id: "branch", type: "string", required: true },
    { id: "kind", type: "enum", required: false, options: ["feature", "bug", "design", "infra"] },
    { id: "work_log", type: "repeating", required: false },
  ],
};

test("sanitizeToolPart makes tool-safe names", () => {
  assert.equal(sanitizeToolPart("programming-task"), "programming_task");
  assert.equal(sanitizeToolPart("api.task/x"), "api_task_x");
});

test("typedToolSchemas: required fields required, enum has options, repeating excluded", () => {
  const { create, update } = typedToolSchemas(PROGRAMMING);
  const createProps = (create as { properties: Record<string, { type?: string; enum?: string[] }> }).properties;
  assert.deepEqual(create.required?.sort(), ["branch", "description", "title"]);
  assert.deepEqual(createProps.kind.enum, ["feature", "bug", "design", "infra"]);
  assert.ok(!("work_log" in createProps), "repeating fields are excluded from create");
  assert.ok("title" in createProps && "status" in createProps && "tags" in createProps);
  const updateProps = (update as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(update.required?.sort(), ["id", "version"]);
  assert.ok("kind" in updateProps && "description" in updateProps);
});

test("splitTypedParams: flat params → title/status/tags + fields map", () => {
  const p = splitTypedParams(PROGRAMMING, {
    title: "t",
    status: "todo",
    tags: ["a"],
    description: "d",
    branch: "feat/x",
    kind: "bug",
    work_log: "ignored",
    bogus: "dropped",
  });
  assert.equal(p.title, "t");
  assert.equal(p.status, "todo");
  assert.deepEqual(p.tags, ["a"]);
  assert.deepEqual(p.fields, { description: "d", branch: "feat/x", kind: "bug" });
});

test("registerTypedTools registers 2 tools per type with sanitized names", () => {
  const names: string[] = [];
  const fakePi = {
    registerTool(def: { name: string }) {
      names.push(def.name);
    },
  };
  const count = registerTypedTools(
    fakePi as never,
    { client: undefined } as never,
    { "programming-task": PROGRAMMING, "research-goal": { id: "research-goal", fields: [] } },
  );
  assert.equal(count, 4);
  assert.deepEqual(names.sort(), [
    "cards_create_programming_task",
    "cards_create_research_goal",
    "cards_update_programming_task",
    "cards_update_research_goal",
  ]);
});

test("typed create schema rejects a bad enum value (client-side)", () => {
  const { create } = typedToolSchemas(PROGRAMMING);
  const bad = { title: "x", description: "d", branch: "b", kind: "bogus" };
  const good = { title: "x", description: "d", branch: "b", kind: "bug" };
  const kind = (create.properties as unknown as Record<string, { enum: string[] }>).kind;
  assert.ok(!kind.enum.includes(bad.kind));
  assert.ok(kind.enum.includes(good.kind));
});
