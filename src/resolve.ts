// Workspace and actor resolution, mirroring the cards CLI's own chains
// (cmd/cards/workspace.go, spec §5.2/§5.4). Pure functions, unit-testable.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** True when dir holds a workspace definition (definitions/workspace.json). */
export function isWorkspaceDir(dir: string): boolean {
  try {
    const p = path.join(dir, "definitions", "workspace.json");
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The one explicit-path rule (mirrors normalizeWorkspaceDir): an explicit
 * path may name the workspace dir itself OR a project root whose `.cards`
 * child is the workspace. Both → ambiguous, fail loudly. Neither →
 * passthrough (opening it fails loudly downstream).
 */
export function normalizeWorkspaceDir(abs: string): string {
  const child = path.join(abs, ".cards");
  const self = isWorkspaceDir(abs);
  const childIs = isWorkspaceDir(child);
  if (self && childIs) {
    throw new Error(
      `ambiguous workspace: both ${abs} and ${child} hold definitions/workspace.json — pass the one you mean`,
    );
  }
  if (childIs) return child;
  return abs;
}

/** Walk up from start looking for a `.cards/` workspace (like git's .git). */
export function findDotCards(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    const cand = path.join(dir, ".cards");
    if (isWorkspaceDir(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export interface ResolveWorkspaceOptions {
  /** Explicit setting (extension config `workspace`). Wins over everything. */
  setting?: string;
  env?: NodeJS.ProcessEnv;
  /** Where the upward `.cards/` search starts (usually ctx.cwd). */
  startDir?: string;
}

/**
 * Workspace resolution chain (spec §5.2): setting → $CARDS_WORKSPACE →
 * nearest .cards/ walking up from startDir → $CARDS_HOME or ~/.cards.
 */
export function resolveWorkspaceDir(opts: ResolveWorkspaceOptions = {}): string {
  const env = opts.env ?? process.env;
  const explicit = opts.setting ?? env.CARDS_WORKSPACE;
  if (explicit && explicit.trim() !== "") {
    return normalizeWorkspaceDir(path.resolve(explicit));
  }
  const found = findDotCards(opts.startDir ?? process.cwd());
  if (found) return found;
  if (env.CARDS_HOME && env.CARDS_HOME.trim() !== "") {
    return path.resolve(env.CARDS_HOME);
  }
  return path.join(homedir(), ".cards");
}

export interface ResolveActorOptions {
  /** Explicit setting (extension config `actor`). Wins over everything. */
  setting?: string;
  env?: NodeJS.ProcessEnv;
  /** Workspace `default_user` (read from workspace.json by the caller). */
  defaultUser?: string;
  /** Optional suffix (e.g. "-pi") to distinguish agent-driven writes. */
  suffix?: string;
}

/**
 * Actor resolution chain (spec §5.4): setting → $CARDS_USER → $USER →
 * workspace default_user. Returns "" when nothing resolves (caller decides).
 */
export function resolveActor(opts: ResolveActorOptions = {}): string {
  const env = opts.env ?? process.env;
  const base =
    (opts.setting && opts.setting.trim()) ||
    (env.CARDS_USER && env.CARDS_USER.trim()) ||
    (env.USER && env.USER.trim()) ||
    (opts.defaultUser && opts.defaultUser.trim()) ||
    "";
  if (base === "") return "";
  return opts.suffix ? `${base}${opts.suffix}` : base;
}

/** Read a workspace's definitions/workspace.json (id, settings.default_user). */
export function readWorkspaceDef(dir: string): { id?: string; settings?: { default_user?: string } } {
  const p = path.join(dir, "definitions", "workspace.json");
  if (!existsSync(p)) {
    throw new Error(`no workspace definition at ${p}`);
  }
  return JSON.parse(readFileSync(p, "utf8")) as { id?: string; settings?: { default_user?: string } };
}
