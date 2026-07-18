// CardsClient: the shared interface both backends implement (spec §5.1),
// plus the write-honesty primitives (§5.5): structured errors and a single
// conflict-retry with idempotency-key reuse.
import { randomUUID } from "node:crypto";

/** A card as returned by the API/CLI. Extra keys pass through. */
export interface Card {
  id: string;
  workspace_id?: string;
  type_id: string;
  title: string;
  status: string;
  owner?: string;
  tags?: string[];
  fields: Record<string, unknown>;
  links?: unknown[];
  comments?: unknown[];
  version: number;
  [k: string]: unknown;
}

/** Workspace introspection payload (GET /v1/workspace). Shape passes through. */
export interface WorkspaceInfo {
  workspace?: { id?: string; name?: string; settings?: { default_user?: string } };
  card_types?: Record<string, unknown>;
  boards?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface CardFilter {
  board_id?: string;
  type_id?: string;
  status?: string;
  owner?: string;
  q?: string;
  limit?: number;
  cursor?: string;
}

export interface CreateCardInput {
  type_id: string;
  title: string;
  fields?: Record<string, unknown>;
  status?: string;
  tags?: string[];
  dry_run?: boolean;
}

/** Delta patch; version is supplied per-call (optimistic concurrency). */
export interface UpdateCardInput {
  title?: string;
  fields?: Record<string, unknown>;
  status?: string;
  owner?: string;
  tags?: string[];
  dry_run?: boolean;
}

export interface TakeNextInput {
  assign_to: string;
  status?: string;
  type_id?: string;
  board_id?: string;
}

/**
 * Structured cards error (spec §5.5, philosophy §9): carries the server's
 * error code/message verbatim plus field/valid_options when present, so
 * agents can self-correct in one retry.
 */
export class CardsError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly field?: string;
  readonly validOptions?: unknown;
  readonly rawBody?: string;

  constructor(
    code: string,
    message: string,
    opts: { httpStatus?: number; field?: string; validOptions?: unknown; rawBody?: string } = {},
  ) {
    super(message);
    this.name = "CardsError";
    this.code = code;
    this.httpStatus = opts.httpStatus;
    this.field = opts.field;
    this.validOptions = opts.validOptions;
    this.rawBody = opts.rawBody;
  }

  /** Parse an HTTP error body: {"error": code, "message": msg, "field"?, "valid_options"?}. */
  static fromHttp(status: number, text: string): CardsError {
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      const code = typeof body.error === "string" ? body.error : `http_${status}`;
      const message = typeof body.message === "string" ? body.message : text;
      return new CardsError(code, message, {
        httpStatus: status,
        field: typeof body.field === "string" ? body.field : undefined,
        validOptions: body.valid_options,
        rawBody: text,
      });
    } catch {
      return new CardsError(`http_${status}`, text || `HTTP ${status}`, { httpStatus: status, rawBody: text });
    }
  }

  /**
   * Parse CLI stderr of the form "cards: <code>: <message>". Falls back to
   * exit code + raw stderr when the pattern doesn't match.
   */
  static fromCli(stderr: string, exitCode: number | null): CardsError {
    const m = stderr.match(/cards: ([a-z_]+): (.+?)(?:\.\s*)?(?:\n|$)/i);
    if (m) {
      return new CardsError(m[1], m[2], { rawBody: stderr });
    }
    return new CardsError(`cli_exit_${exitCode ?? "unknown"}`, stderr.trim() || "cards CLI failed", {
      rawBody: stderr,
    });
  }
}

export function isVersionConflict(err: unknown): err is CardsError {
  return (
    err instanceof CardsError &&
    (err.code === "version_conflict" || err.httpStatus === 409 || /stale version/i.test(err.message))
  );
}

/**
 * The client interface (spec card 2). Concrete backends: HttpCardsClient
 * (src/backend-http.ts) and CliCardsClient (src/backend-cli.ts).
 */
export abstract class CardsClient {
  abstract readonly mode: "http" | "cli";

  /** Workspace introspection (definitions, boards, types). */
  abstract workspace(): Promise<WorkspaceInfo>;

  /**
   * Verify the backing workspace matches expectedDir (spec §5.2): compare
   * workspace ids and throw a loud workspace_mismatch on divergence — never
   * a silent cross-board write.
   */
  abstract verifyWorkspace(expectedDir: string): Promise<void>;

  abstract listCards(filter?: CardFilter): Promise<Card[]>;

  /** Accepts a full id or the last-8 short id; ambiguity errors surface loudly. */
  abstract getCard(id: string): Promise<Card>;

  /** FTS search — `q` filter over listCards on both backends. */
  async searchCards(q: string): Promise<Card[]> {
    return this.listCards({ q });
  }

  abstract createCard(input: CreateCardInput): Promise<Card>;

  /**
   * Single patch attempt. Backends implement this; callers use updateCard.
   * opKey carries the logical operation's idempotency key (reused across
   * conflict retries per §5.5).
   */
  protected abstract updateCardOnce(
    id: string,
    input: UpdateCardInput,
    version: number,
    opKey?: string,
  ): Promise<Card>;

  /**
   * Patch with one honest conflict retry (§5.5): on version_conflict,
   * re-GET, re-apply the same delta at the fresh version, retry once with
   * the SAME idempotency key. A second conflict throws verbatim.
   */
  async updateCard(id: string, input: UpdateCardInput, version: number): Promise<Card> {
    const opKey = randomUUID();
    try {
      return await this.updateCardOnce(id, input, version, opKey);
    } catch (err) {
      if (!isVersionConflict(err)) throw err;
      const fresh = await this.getCard(id);
      return await this.updateCardOnce(id, input, fresh.version, opKey);
    }
  }

  abstract addComment(id: string, body: string): Promise<unknown>;

  abstract appendEntry(
    id: string,
    field: string,
    entry: Record<string, unknown>,
    version: number,
  ): Promise<unknown>;

  abstract claim(id: string, version: number, status?: string): Promise<Card>;

  abstract release(id: string, version: number, status?: string): Promise<Card>;

  /** Oldest matching unowned card, atomically claimed; null when none/raced. */
  abstract takeNext(input: TakeNextInput): Promise<Card | null>;

  /**
   * Export committed card state (backlog.jsonl semantics). Filesystem-scoped:
   * the CLI backend implements it; HTTP throws unsupported_backend.
   */
  abstract exportState(outPath: string): Promise<void>;

  /** Register the actor as a workspace user (kind agent); already-exists is OK. */
  abstract registerUser(id: string, kind?: string, displayName?: string): Promise<void>;
}
