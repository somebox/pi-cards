// CLI backend: one spawn per op against the serverless `cards` binary
// (spec §5.1). Global flags peel before the verb:
//   cards --workspace <dir> --as <actor> --json <verb> ...
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
import { readWorkspaceDef, resolveCardsBin } from "./resolve.ts";

const execFileP = promisify(execFile);

export interface CliBackendOptions {
  /** Workspace directory (resolved via src/resolve.ts). */
  workspace: string;
  actor: string;
  /** cards binary; default $CARDS_BIN, else "cards" on PATH. */
  bin?: string;
}

export class CliCardsClient extends CardsClient {
  readonly mode = "cli" as const;
  private readonly workspaceDir: string;
  private readonly actor: string;
  private readonly bin: string;

  constructor(opts: CliBackendOptions) {
    super();
    this.workspaceDir = opts.workspace;
    this.actor = opts.actor;
    this.bin = resolveCardsBin({ bin: opts.bin }).bin;
  }

  /** Run the CLI, returning stdout. stderr maps to a structured CardsError. */
  private async run(args: string[]): Promise<string> {
    const full = ["--workspace", this.workspaceDir, "--as", this.actor, ...args];
    try {
      const { stdout } = await execFileP(this.bin, full, {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      return stdout;
    } catch (err) {
      const e = err as { stderr?: string; code?: number | string | null; message?: string };
      if (e.stderr !== undefined && typeof e.code === "number") {
        throw CardsError.fromCli(e.stderr, e.code);
      }
      if (e.code === "ENOENT") {
        throw new CardsError(
          "cli_spawn_failed",
          `cards binary not found (${this.bin}). Install with: go install github.com/somebox/cards/cmd/cards@latest (or set CARDS_BIN / add ~/go/bin to PATH)`,
        );
      }
      if (e.stderr !== undefined) throw CardsError.fromCli(e.stderr, null);
      throw new CardsError("cli_spawn_failed", e.message ?? String(err));
    }
  }

  private async json(args: string[]): Promise<unknown> {
    const out = await this.run(["--json", ...args]);
    if (out.trim() === "") return undefined;
    return JSON.parse(out);
  }

  private async jsonl(args: string[]): Promise<unknown[]> {
    const out = await this.run(["--jsonl", ...args]);
    return out
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  }

  async workspace(): Promise<WorkspaceInfo> {
    return (await this.json(["workspace"])) as WorkspaceInfo;
  }

  async verifyWorkspace(expectedDir: string): Promise<void> {
    const expected = readWorkspaceDef(expectedDir).id;
    const actual = readWorkspaceDef(this.workspaceDir).id;
    if (expected && actual && expected !== actual) {
      throw new CardsError(
        "workspace_mismatch",
        `CLI workspace "${actual}" (${this.workspaceDir}) does not match ${expectedDir} ("${expected}") — refusing cross-board writes`,
      );
    }
  }

  async listCards(filter: CardFilter = {}): Promise<Card[]> {
    const args = ["list"];
    if (filter.board_id) args.push("--board", filter.board_id);
    if (filter.type_id) args.push("--type", filter.type_id);
    if (filter.status) args.push("--status", filter.status);
    if (filter.owner) args.push("--owner", filter.owner);
    if (filter.q) args.push("--q", filter.q);
    if (filter.limit !== undefined) args.push("--limit", String(filter.limit));
    if (filter.cursor) args.push("--cursor", filter.cursor);
    return (await this.jsonl(args)) as Card[];
  }

  async getCard(id: string): Promise<Card> {
    return (await this.json(["get", id])) as Card;
  }

  private static fieldArgs(fields: Record<string, unknown> | undefined): string[] {
    if (!fields) return [];
    const args: string[] = [];
    for (const [k, v] of Object.entries(fields)) {
      // The CLI decodes JSON-looking values; plain strings pass verbatim.
      const s = typeof v === "string" ? v : JSON.stringify(v);
      args.push("--field", `${k}=${s}`);
    }
    return args;
  }

  async createCard(input: CreateCardInput): Promise<Card> {
    const args = ["create", "--type", input.type_id, "--title", input.title];
    if (input.status) args.push("--status", input.status);
    for (const t of input.tags ?? []) args.push("--tag", t);
    args.push(...CliCardsClient.fieldArgs(input.fields));
    if (input.dry_run) args.push("--dry-run");
    return (await this.json(args)) as Card;
  }

  protected async updateCardOnce(
    id: string,
    input: UpdateCardInput,
    version: number,
    _opKey?: string,
  ): Promise<Card> {
    const args = ["patch", id, "--version", String(version)];
    if (input.title) args.push("--title", input.title);
    if (input.status) args.push("--status", input.status);
    if (input.owner !== undefined) args.push("--owner", input.owner);
    for (const t of input.tags ?? []) args.push("--tag", t);
    args.push(...CliCardsClient.fieldArgs(input.fields));
    if (input.dry_run) args.push("--dry-run");
    return (await this.json(args)) as Card;
  }

  async addComment(id: string, body: string): Promise<unknown> {
    return this.json(["comment", "add", id, "--body", body]);
  }

  async appendEntry(
    id: string,
    field: string,
    entry: Record<string, unknown>,
    version: number,
  ): Promise<unknown> {
    return this.json(["append", id, field, "--version", String(version), "--entry-json", JSON.stringify(entry)]);
  }

  async claim(id: string, version: number, status?: string): Promise<Card> {
    const args = ["claim", id, "--version", String(version)];
    if (status) args.push("--status", status);
    return (await this.json(args)) as Card;
  }

  /**
   * CLI has no `release` verb (api-surface §13 gap), and the candidate
   * mapping `patch --owner ""` is FALSIFIED: the CLI treats an empty owner
   * as "no change" (integration-tested against the real binary). Honest
   * failure per spec §5.5: throw a structured error naming the HTTP route.
   */
  async release(_id: string, _version: number, _status?: string): Promise<Card> {
    throw new CardsError(
      "unsupported_backend",
      "release has no CLI verb (use the HTTP backend: POST /v1/cards/:id/release); `cards patch --owner \"\"` does not clear ownership",
    );
  }

  async takeNext(input: TakeNextInput): Promise<Card | null> {
    const args = ["take-next", "--assign-to", input.assign_to];
    if (input.status) args.push("--status", input.status);
    if (input.type_id) args.push("--type", input.type_id);
    if (input.board_id) args.push("--board", input.board_id);
    const payload = (await this.json(args)) as { card?: Card | null } | Card | null | undefined;
    if (payload === null || payload === undefined) return null;
    if (typeof payload === "object" && "card" in payload) {
      return (payload as { card?: Card | null }).card ?? null;
    }
    return payload as Card;
  }

  async exportState(outPath: string): Promise<void> {
    await this.run(["export", "--state-only", "--out", outPath]);
  }

  async registerUser(id: string, kind = "agent", displayName?: string): Promise<void> {
    const args = ["users", "register", "--id", id, "--kind", kind];
    if (displayName) args.push("--display-name", displayName);
    try {
      await this.run(args);
    } catch (err) {
      // Open registration (spec §5.4): already-registered is not an error.
      if (err instanceof CardsError && /exist|taken|conflict|duplicate/i.test(err.message)) return;
      throw err;
    }
  }
}
