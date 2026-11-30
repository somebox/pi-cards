// CLI capability probe (cards c3d8546+): does the `cards` binary on PATH
// support a given subcommand? Used to gate the status-only stale-claim
// fallback in work.ts on the availability of `cards release`.
//
// The probe calls exec directly (NOT through defaultExec) so that native
// spawn errors (ENOENT for a missing binary) are preserved on err.code.
// defaultExec normalizes those into {code: 1}, which would collapse
// "absent" and "unsupported" into one indistinguishable bucket.
//
// A successful probe = clean exit (the cards CLI returns 0 even for
// `cli.ErrHelp`). Any non-zero exit means the binary is present but the
// subcommand is not supported; we treat that as "unsupported" and keep
// the legacy fallback.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CardsError } from "./client.ts";
import { resolveCardsBin } from "./resolve.ts";

/** Test seam: substitute the exec impl. Default = promisified child_process.execFile. */
type ExecFn = (
  cmd: string,
  args: string[],
  opts: { encoding: "utf8" },
) => Promise<{ stdout: string; stderr: string }>;
let _exec: ExecFn = (cmd, args, opts) =>
  promisify(execFile)(cmd, args, opts) as unknown as Promise<{ stdout: string; stderr: string }>;
export const _internals = {
  setExec(fn: ExecFn): void {
    _exec = fn;
  },
  resetExec(): void {
    _exec = (cmd, args, opts) =>
      promisify(execFile)(cmd, args, opts) as unknown as Promise<{ stdout: string; stderr: string }>;
  },
};

export type ReleaseVerbSupport = "supported" | "unsupported" | "absent";

/**
 * One-shot probe: does `cards` on PATH support `release <id> --help`?
 * Cached on SessionState by the caller; safe to call repeatedly.
 */
export async function probeReleaseVerb(workspace: string): Promise<ReleaseVerbSupport> {
  const bin = resolveCardsBin().bin;
  try {
    await _exec(bin, ["--workspace", workspace, "release", "--help"], { encoding: "utf8" });
    return "supported";
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    // ENOENT = the binary isn't on PATH. CLI is the default backend for
    // agentic use, so the only way to land here in HTTP mode is a config
    // that explicitly opted in (cfg.url / CARDS_URL); CLI mode without the
    // binary on PATH means every command will fail. Callers should warn the
    // user when an `absent` verdict lands in CLI mode.
    if (e?.code === "ENOENT") return "absent";
    // Any other failure (non-zero exit on `release --help` from an older
    // binary, permission error, etc.) → conservatively unsupported.
    return "unsupported";
  }
}

/**
 * Shell out to `cards release <id> --version N [--status S]`. Mirrors the
 * HTTP /release contract: clears owner, optionally transitions, returns the
 * updated card. On a structured CLI error (cards exits non-zero with a
 * "cards: <code>: <message>" stderr pattern) we surface a CardsError so
 * the caller can handle version conflicts etc. the same way as HTTP.
 *
 * Throws CardsError on version_conflict / not_found / etc.; returns true
 * on success; returns false on a non-CLI OS-level spawn failure so the
 * caller can fall through to the status-patch fallback.
 */
export async function execReleaseViaCli(
  workspace: string,
  id: string,
  version: number,
  status?: string,
): Promise<boolean> {
  const bin = resolveCardsBin().bin;
  const args = ["--workspace", workspace, "release", id, "--version", String(version)];
  if (status) args.push("--status", status);
  try {
    await _exec(bin, args, { encoding: "utf8" });
    return true;
  } catch (err) {
    const e = err as { stderr?: string; code?: number | null; message?: string };
    if (e.stderr !== undefined) {
      // Surface as a CardsError so the caller sees the same structured
      // shape they get from the HTTP backend (version_conflict, not_found…).
      throw CardsError.fromCli(e.stderr, e.code ?? null);
    }
    return false;
  }
}
