// HTTP backend: fetch against a running `cards serve` (spec §5.1).
// Actor via X-Work-Cards-Actor; Idempotency-Key per logical op, reused
// across the conflict retry (§5.5).
import { randomUUID } from "node:crypto";
import {
  CardsClient,
  CardsError,
  type Card,
  type CardFilter,
  type CreateCardInput,
  type TakeNextInput,
  type UpdateCardInput,
  type WorkspaceInfo,
} from "./client.ts";
import { readWorkspaceDef } from "./resolve.ts";

export interface HttpBackendOptions {
  /** Base URL; default $CARDS_URL, else http://127.0.0.1:8787. */
  baseUrl?: string;
  actor: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
}

export class HttpCardsClient extends CardsClient {
  readonly mode = "http" as const;
  private readonly base: string;
  private readonly actor: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: HttpBackendOptions) {
    super();
    this.base = (opts.baseUrl ?? process.env.CARDS_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
    this.actor = opts.actor;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async req(
    method: string,
    path: string,
    body?: unknown,
    opKey?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = { "X-Work-Cards-Actor": this.actor };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET") headers["Idempotency-Key"] = opKey ?? randomUUID();
    const res = await this.fetchFn(`${this.base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw CardsError.fromHttp(res.status, text);
    return text === "" ? undefined : JSON.parse(text);
  }

  async workspace(): Promise<WorkspaceInfo> {
    return (await this.req("GET", "/v1/workspace")) as WorkspaceInfo;
  }

  async verifyWorkspace(expectedDir: string): Promise<void> {
    const expected = readWorkspaceDef(expectedDir).id;
    const info = await this.workspace();
    const actual = info.workspace?.id;
    if (expected && actual && expected !== actual) {
      throw new CardsError(
        "workspace_mismatch",
        `server workspace "${actual}" does not match ${expectedDir} ("${expected}") — refusing cross-board writes`,
      );
    }
  }

  async listCards(filter: CardFilter = {}): Promise<Card[]> {
    const params = new URLSearchParams();
    if (filter.board_id) params.set("board_id", filter.board_id);
    if (filter.type_id) params.set("type_id", filter.type_id);
    if (filter.status) params.set("status", filter.status);
    if (filter.owner) params.set("owner", filter.owner);
    if (filter.q) params.set("q", filter.q);
    if (filter.limit !== undefined) params.set("limit", String(filter.limit));
    if (filter.cursor) params.set("cursor", filter.cursor);
    const qs = params.toString();
    const payload = (await this.req("GET", `/v1/cards${qs ? `?${qs}` : ""}`)) as
      | { items?: Card[] }
      | Card[];
    if (Array.isArray(payload)) return payload;
    return payload.items ?? [];
  }

  async getCard(id: string): Promise<Card> {
    return (await this.req("GET", `/v1/cards/${encodeURIComponent(id)}`)) as Card;
  }

  async createCard(input: CreateCardInput): Promise<Card> {
    return (await this.req("POST", "/v1/cards", input)) as Card;
  }

  protected async updateCardOnce(
    id: string,
    input: UpdateCardInput,
    version: number,
    opKey?: string,
  ): Promise<Card> {
    return (await this.req("PATCH", `/v1/cards/${encodeURIComponent(id)}`, { ...input, version }, opKey)) as Card;
  }

  async addComment(id: string, body: string): Promise<unknown> {
    return this.req("POST", `/v1/cards/${encodeURIComponent(id)}/comments`, { body });
  }

  async appendEntry(
    id: string,
    field: string,
    entry: Record<string, unknown>,
    version: number,
  ): Promise<unknown> {
    return this.req(
      "POST",
      `/v1/cards/${encodeURIComponent(id)}/fields/${encodeURIComponent(field)}/append`,
      { entry, version },
    );
  }

  async claim(id: string, version: number, status?: string): Promise<Card> {
    return (await this.req("POST", `/v1/cards/${encodeURIComponent(id)}/claim`, {
      version,
      ...(status ? { status } : {}),
    })) as Card;
  }

  async release(id: string, version: number, status?: string): Promise<Card> {
    return (await this.req("POST", `/v1/cards/${encodeURIComponent(id)}/release`, {
      version,
      ...(status ? { status } : {}),
    })) as Card;
  }

  async takeNext(input: TakeNextInput): Promise<Card | null> {
    const payload = (await this.req("POST", "/v1/cards/take-next", input)) as
      | { card?: Card | null }
      | Card
      | null;
    if (payload === null) return null;
    if (typeof payload === "object" && "card" in payload) {
      return (payload as { card?: Card | null }).card ?? null;
    }
    return payload as Card;
  }

  async exportState(_outPath: string): Promise<void> {
    throw new CardsError(
      "unsupported_backend",
      "export is filesystem-scoped (backlog.jsonl); use the CLI backend against the workspace dir",
    );
  }

  async registerUser(id: string, kind = "agent", displayName?: string): Promise<void> {
    try {
      await this.req("POST", "/v1/users", { id, kind, ...(displayName ? { display_name: displayName } : {}) });
    } catch (err) {
      // Open registration (spec §5.4): already-registered is not an error.
      if (err instanceof CardsError && /exist|taken|conflict|duplicate/i.test(err.message)) return;
      throw err;
    }
  }
}
