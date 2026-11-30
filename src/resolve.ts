// Workspace and actor resolution, mirroring the cards CLI's own chains
// (cmd/cards/workspace.go, spec §5.2/§5.4). Pure functions, unit-testable.
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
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

export type WorkspaceSource =
  | "config"
  | "env:CARDS_WORKSPACE"
  | "dotcards"
  | "env:CARDS_HOME"
  | "default_home";

export interface WorkspaceResolution {
  dir: string;
  source: WorkspaceSource;
  exists: boolean;
  /** Human-readable locations checked in resolution order. */
  searched: string[];
}

/**
 * Resolve workspace + record every location checked so diagnostics can tell
 * the user/agent exactly why no workspace was found.
 */
export function inspectWorkspaceResolution(opts: ResolveWorkspaceOptions = {}): WorkspaceResolution {
  const env = opts.env ?? process.env;
  const startDir = path.resolve(opts.startDir ?? process.cwd());

  if (opts.setting && opts.setting.trim() !== "") {
    const dir = normalizeWorkspaceDir(path.resolve(opts.setting));
    return { dir, source: "config", exists: isWorkspaceDir(dir), searched: [dir] };
  }
  if (env.CARDS_WORKSPACE && env.CARDS_WORKSPACE.trim() !== "") {
    const dir = normalizeWorkspaceDir(path.resolve(env.CARDS_WORKSPACE));
    return { dir, source: "env:CARDS_WORKSPACE", exists: isWorkspaceDir(dir), searched: [dir] };
  }

  const searched = [`.cards/ walking up from ${startDir}`];
  const found = findDotCards(startDir);
  if (found) {
    return { dir: found, source: "dotcards", exists: true, searched };
  }

  if (env.CARDS_HOME && env.CARDS_HOME.trim() !== "") {
    const dir = path.resolve(env.CARDS_HOME);
    searched.push(dir);
    return { dir, source: "env:CARDS_HOME", exists: isWorkspaceDir(dir), searched };
  }

  const homeDefault = path.join(homedir(), ".cards");
  searched.push(homeDefault);
  return {
    dir: homeDefault,
    source: "default_home",
    exists: isWorkspaceDir(homeDefault),
    searched,
  };
}

/**
 * Workspace resolution chain (spec §5.2): setting → $CARDS_WORKSPACE →
 * nearest .cards/ walking up from startDir → $CARDS_HOME or ~/.cards.
 */
export function resolveWorkspaceDir(opts: ResolveWorkspaceOptions = {}): string {
  return inspectWorkspaceResolution(opts).dir;
}

export interface ResolveBinOptions {
  /** Explicit binary path or name. Wins over $CARDS_BIN and PATH. */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Test seam for executable checks. */
  isExecutable?: (p: string) => boolean;
}

export interface ResolvedBin {
  /** Executable string passed to execFile/spawn ("cards" when on PATH, else full path). */
  bin: string;
  /** Full resolved path on disk when found. */
  resolvedPath?: string;
  found: boolean;
  source: "option" | "env:CARDS_BIN" | "path" | "fallback" | "missing";
  checked: string[];
}

function defaultIsExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function findOnPath(
  name: string,
  envPath: string | undefined,
  isExec: (p: string) => boolean,
): string | null {
  if (!envPath) return null;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, name);
    if (isExec(cand)) return cand;
  }
  return null;
}

/**
 * Locate the `cards` CLI binary: explicit option → $CARDS_BIN → PATH →
 * common Go/Homebrew install locations (~/go/bin/cards, $GOPATH/bin/cards,
 * /opt/homebrew/bin/cards, /usr/local/bin/cards, ~/.local/bin/cards).
 *
 * Non-login subshells often omit ~/go/bin from PATH even when `go install`
 * succeeded; checking the standard Go bin path avoids spurious ENOENTs.
 */
export function resolveCardsBin(opts: ResolveBinOptions = {}): ResolvedBin {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  const isExec = opts.isExecutable ?? defaultIsExecutable;
  const binName = process.platform === "win32" ? "cards.exe" : "cards";
  const checked: string[] = [];

  const checkExplicit = (
    raw: string,
    source: "option" | "env:CARDS_BIN",
  ): ResolvedBin => {
    const hasSep = raw.includes("/") || raw.includes("\\");
    if (hasSep) {
      const abs = path.resolve(raw);
      checked.push(abs);
      const found = isExec(abs);
      return { bin: abs, resolvedPath: found ? abs : undefined, found, source, checked };
    }
    checked.push(`${raw} (on PATH)`);
    const onPath = findOnPath(raw, env.PATH, isExec);
    return { bin: raw, resolvedPath: onPath ?? undefined, found: onPath !== null, source, checked };
  };

  if (opts.bin && opts.bin.trim() !== "") {
    return checkExplicit(opts.bin.trim(), "option");
  }
  if (env.CARDS_BIN && env.CARDS_BIN.trim() !== "") {
    return checkExplicit(env.CARDS_BIN.trim(), "env:CARDS_BIN");
  }

  checked.push("PATH");
  const onPath = findOnPath(binName, env.PATH, isExec);
  if (onPath) {
    return { bin: binName, resolvedPath: onPath, found: true, source: "path", checked };
  }

  const fallbacks: string[] = [];
  if (env.GOPATH && env.GOPATH.trim() !== "") {
    for (const gp of env.GOPATH.split(path.delimiter)) {
      if (gp) fallbacks.push(path.join(gp, "bin", binName));
    }
  }
  fallbacks.push(
    path.join(home, "go", "bin", binName),
    path.join("/opt/homebrew/bin", binName),
    path.join("/usr/local/bin", binName),
    path.join(home, ".local", "bin", binName),
  );

  const seen = new Set<string>();
  for (const cand of fallbacks) {
    const norm = path.resolve(cand);
    if (seen.has(norm)) continue;
    seen.add(norm);
    checked.push(norm);
    if (isExec(norm)) {
      return { bin: norm, resolvedPath: norm, found: true, source: "fallback", checked };
    }
  }

  return { bin: binName, found: false, source: "missing", checked };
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

/**
 * Check whether a workspace has a non-empty committed backlog.jsonl snapshot.
 * Used when the live DB returns 0 cards to surface a `cards import` hint
 * instead of letting the caller think the repo has no cards.
 */
export function checkBacklogSnapshot(dir: string): { file: string; lines: number } | null {
  if (!dir) return null;
  const file = path.join(dir, "backlog.jsonl");
  if (!existsSync(file)) return null;
  try {
    const content = readFileSync(file, "utf8");
    const lines = content.split("\n").filter((l) => l.trim() !== "").length;
    return lines > 0 ? { file, lines } : null;
  } catch {
    return null;
  }
}
