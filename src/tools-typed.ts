// Typed per-type tools (spec §6.3 "Later", MCP parity): after backend
// resolution, register cards_create_<type> / cards_update_<type> with
// schemas generated from each card type's field defs — enums become real
// StringEnum options, so bad values fail client-side, not server-side.
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TObject, type TProperties, type TSchema } from "typebox";
import type { CardsClient } from "./client.ts";
import { writeHandlers } from "./tools-write.ts";
import type { SessionState } from "./session.ts";

export interface FieldDef {
  id: string;
  type: string;
  required?: boolean;
  options?: string[];
  description?: string;
}

export interface CardTypeDef {
  id: string;
  name?: string;
  fields?: FieldDef[];
}

/** Tool-name-safe fragment (cards_create_programming_task). */
export function sanitizeToolPart(id: string): string {
  return id.replace(/[^a-zA-Z0-9_]/g, "_");
}

/** Field types that map to typed-tool params; repeating/artifact are excluded
 * (use cards_append_entry / the artifact routes). */
const SCALAR_TYPES = new Set(["string", "text", "date", "number", "boolean", "user", "enum"]);

function fieldParamSchema(f: FieldDef): TSchema {
  const description = f.description ?? `${f.id} (${f.type})`;
  let base;
  if (f.type === "enum" && Array.isArray(f.options) && f.options.length > 0) {
    base = StringEnum(f.options, { description });
  } else if (f.type === "number") {
    base = Type.Number({ description });
  } else if (f.type === "boolean") {
    base = Type.Boolean({ description });
  } else {
    base = Type.String({ description });
  }
  return f.required ? base : Type.Optional(base);
}

/** Generated create/update schemas for one card type (exported for tests). */
export function typedToolSchemas(ct: CardTypeDef): { create: TObject; update: TObject } {
  const createFields: TProperties = {
    title: Type.String({ description: "Card title" }),
    status: Type.Optional(Type.String({ description: "Initial column" })),
    tags: Type.Optional(Type.Array(Type.String())),
    dry_run: Type.Optional(Type.Boolean()),
  };
  const updateFields: TProperties = {
    id: Type.String({ description: "Full or leading-8 short id" }),
    version: Type.Number({ description: "Current version from cards_get" }),
    title: Type.Optional(Type.String()),
    status: Type.Optional(Type.String()),
    dry_run: Type.Optional(Type.Boolean()),
  };
  for (const f of ct.fields ?? []) {
    if (!SCALAR_TYPES.has(f.type)) continue;
    createFields[f.id] = fieldParamSchema(f);
    updateFields[f.id] = Type.Optional(fieldParamSchema({ ...f, required: false }));
  }
  return {
    create: Type.Object(createFields) as TObject,
    update: Type.Object(updateFields) as TObject,
  };
}

/** Split flat tool params into title/status/tags/dry_run + field map. */
export function splitTypedParams(
  ct: CardTypeDef,
  params: Record<string, unknown>,
): { title?: string; status?: string; tags?: string[]; dry_run?: boolean; fields: Record<string, unknown> } {
  const scalarIds = new Set((ct.fields ?? []).filter((f) => SCALAR_TYPES.has(f.type)).map((f) => f.id));
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (scalarIds.has(k) && v !== undefined) fields[k] = v;
  }
  return {
    title: params.title as string | undefined,
    status: params.status as string | undefined,
    tags: params.tags as string[] | undefined,
    dry_run: params.dry_run as boolean | undefined,
    fields,
  };
}

/** Register cards_create_<type>/cards_update_<type> for every card type.
 * Returns the count registered (×2 tools). */
export function registerTypedTools(
  pi: ExtensionAPI,
  session: SessionState,
  cardTypes: Record<string, CardTypeDef>,
): number {
  let count = 0;
  for (const ct of Object.values(cardTypes)) {
    const san = sanitizeToolPart(ct.id);
    const schemas = typedToolSchemas(ct);

    pi.registerTool({
      name: `cards_create_${san}`,
      label: `Cards Create ${ct.name ?? ct.id}`,
      description: `Create a ${ct.id} card with typed parameters (validated client-side). ${describeRequired(ct)}`,
      parameters: schemas.create,
      async execute(_id, params) {
        const p = splitTypedParams(ct, params as Record<string, unknown>);
        const { text } = await writeHandlers.create(session, {
          type_id: ct.id,
          title: p.title ?? "",
          fields: p.fields,
          status: p.status,
          tags: p.tags,
          dry_run: p.dry_run,
        });
        return { content: [{ type: "text", text }], details: { text } };
      },
    });

    pi.registerTool({
      name: `cards_update_${san}`,
      label: `Cards Update ${ct.name ?? ct.id}`,
      description: `Patch a ${ct.id} card (version-checked with one automatic conflict retry).`,
      parameters: schemas.update,
      async execute(_id, params) {
        const raw = params as Record<string, unknown>;
        const p = splitTypedParams(ct, raw);
        const { text } = await writeHandlers.update(session, {
          id: raw.id as string,
          version: raw.version as number,
          title: p.title,
          status: p.status,
          fields: p.fields,
          dry_run: p.dry_run,
        });
        return { content: [{ type: "text", text }], details: { text } };
      },
    });
    count += 2;
  }
  return count;
}

function describeRequired(ct: CardTypeDef): string {
  const req = (ct.fields ?? []).filter((f) => f.required && SCALAR_TYPES.has(f.type)).map((f) => f.id);
  return req.length > 0 ? `Required: ${req.join(", ")}.` : "";
}

/** Fetch card types and register typed tools (session_start wiring). */
export async function registerTypedToolsFromWorkspace(
  pi: ExtensionAPI,
  session: SessionState,
  client: CardsClient,
): Promise<number> {
  const ws = await client.workspace();
  const cardTypes = (ws.card_types ?? {}) as Record<string, CardTypeDef>;
  return registerTypedTools(pi, session, cardTypes);
}
