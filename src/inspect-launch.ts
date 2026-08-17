// Launch the standalone Go inspector (P2.4). Build-on-demand: the npm
// package ships inspector/ *sources*; the binary is built once per source
// hash into ~/.cache/pi-cards/inspector/ and reused. No go toolchain →
// a printed command + graceful fallback, never a hard failure.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** inspector/ source root inside the installed package. */
export function inspectorSrcDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "inspector");
}

/** Deterministic hash of the inspector sources (go files + go.mod/sum). */
export function sourceHash(dir = inspectorSrcDir()): string {
  const h = createHash("sha256");
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) {
        walk(p);
      } else if (/\.(go|mod|sum)$/.test(name)) {
        h.update(p.slice(dir.length));
        h.update(readFileSync(p));
      }
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 16);
}

export function cachedBinaryPath(hash: string): string {
  return path.join(homedir(), ".cache", "pi-cards", "inspector", hash, "pi-cards-inspector");
}

export interface EnsureResult {
  ok: boolean;
  binary?: string;
  /** Human guidance when ok=false (no go, build failed, …). */
  message?: string;
}

/** Build (once per source hash) or reuse the cached inspector binary. */
export async function ensureInspectorBinary(deps?: {
  srcDir?: string;
  exec?: typeof execFileP;
}): Promise<EnsureResult> {
  const srcDir = deps?.srcDir ?? inspectorSrcDir();
  const exec = deps?.exec ?? execFileP;
  if (!existsSync(path.join(srcDir, "go.mod"))) {
    return { ok: false, message: `inspector sources missing at ${srcDir}` };
  }
  const bin = cachedBinaryPath(sourceHash(srcDir));
  if (existsSync(bin)) return { ok: true, binary: bin };
  try {
    await exec("go", ["version"]);
  } catch {
    return {
      ok: false,
      message:
        "the runners inspector needs a Go toolchain (>= 1.26) to build once — install Go, or run:\n" +
        `  cd ${srcDir} && go build -o <path> ./cmd/pi-cards-inspector`,
    };
  }
  mkdirSync(path.dirname(bin), { recursive: true });
  // Atomic publish: concurrent --inspect sessions must not race on the same -o path.
  const tmp = `${bin}.tmp.${process.pid}.${Date.now()}`;
  try {
    await exec("go", ["build", "-o", tmp, "./cmd/pi-cards-inspector"], { cwd: srcDir } as never);
    if (existsSync(bin)) {
      // Another session won the race; keep the winner and drop our temp.
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      return { ok: true, binary: bin };
    }
    renameSync(tmp, bin);
    return { ok: true, binary: bin };
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    return { ok: false, message: `inspector build failed: ${(err as Error).message.slice(0, 400)}` };
  }
}

export type LaunchMechanism = "tmux" | "terminal" | "print";

/** Pick how to open a second terminal for the TUI. Print is the safe default. */
export function pickMechanism(env: NodeJS.ProcessEnv = process.env): LaunchMechanism {
  if (env.TMUX) return "tmux";
  if (env.TERMINAL) return "terminal";
  return "print";
}

export interface LaunchPlan {
  mechanism: LaunchMechanism;
  /** Command to run (tmux/terminal) or to print for the user (print). */
  command: string[];
}

/** POSIX single-quote so tmux's shell-command cannot reinterpret tokens. */
export function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildLaunchPlan(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): LaunchPlan {
  const inspectorCmd = [binary, ...args];
  switch (pickMechanism(env)) {
    case "tmux":
      // tmux split-window takes a shell-command string; quote every argv token.
      return {
        mechanism: "tmux",
        command: ["tmux", "split-window", "-h", inspectorCmd.map(shellSingleQuote).join(" ")],
      };
    case "terminal":
      return { mechanism: "terminal", command: [env.TERMINAL!, "-e", ...inspectorCmd] };
    default:
      return { mechanism: "print", command: inspectorCmd };
  }
}

/**
 * Launch (or print) the inspector. Returns a user-facing status line.
 * pi owns the current terminal, so the TUI must live in another pane/window;
 * when we can't open one we print the exact command instead of guessing.
 */
export async function launchInspector(
  args: string[],
  deps?: {
    env?: NodeJS.ProcessEnv;
    ensure?: () => Promise<EnsureResult>;
    spawnFn?: typeof spawn;
  },
): Promise<{ ok: boolean; message: string }> {
  const env = deps?.env ?? process.env;
  const ensured = await (deps?.ensure ?? ensureInspectorBinary)();
  if (!ensured.ok || !ensured.binary) {
    return { ok: false, message: ensured.message ?? "inspector unavailable" };
  }
  const plan = buildLaunchPlan(ensured.binary, args, env);
  if (plan.mechanism === "print") {
    return {
      ok: true,
      message: `run the inspector in another terminal:\n  ${plan.command.join(" ")}`,
    };
  }
  const doSpawn = deps?.spawnFn ?? spawn;
  try {
    const child = doSpawn(plan.command[0]!, plan.command.slice(1), {
      detached: true,
      stdio: "ignore",
      env,
    });
    // Wait for spawn success or async 'error' (ENOENT for missing tmux/TERMINAL).
    // Sync throws are caught below; mocks that neither emit nor throw settle via timeout.
    const outcome = await new Promise<{ ok: boolean; err?: Error }>((resolve) => {
      let settled = false;
      const settle = (ok: boolean, err?: Error) => {
        if (settled) return;
        settled = true;
        resolve({ ok, err });
      };
      child.once?.("error", (err: Error) => settle(false, err));
      child.once?.("spawn", () => settle(true));
      // Node emits 'spawn' promptly on success; give async ENOENT a beat, then assume ok
      // for EventEmitter stubs that never fire either event.
      setTimeout(() => settle(true), 50);
    });
    if (!outcome.ok) {
      const msg = outcome.err?.message ?? "spawn failed";
      return { ok: false, message: `could not open via ${plan.mechanism} (${msg}); run:\n  ${ensured.binary} ${args.join(" ")}` };
    }
    child.unref?.();
    return { ok: true, message: `inspector opened via ${plan.mechanism}` };
  } catch (err) {
    return {
      ok: false,
      message: `could not open via ${plan.mechanism} (${(err as Error).message}); run:\n  ${ensured.binary} ${args.join(" ")}`,
    };
  }
}
