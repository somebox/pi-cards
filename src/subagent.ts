// Subagent spawning (spec §6.5, open question #3): one isolated function so
// the mechanism can move (built-in Agent tool vs `pi -p` exec) without
// touching the execution flow. Mechanism per pi 0.80.10 subagent example:
// spawn `pi --mode json -p --no-session "Task: …"`, parse JSONL stdout,
// final output = last assistant text part.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface SubagentResult {
  /** Last assistant text (the agent's final answer/summary). */
  text: string;
  exitCode: number | null;
  /** True when aborted via signal. */
  aborted: boolean;
  /** Set when the process failed to spawn or exited non-zero. */
  error?: string;
}

export interface SubagentOptions {
  prompt: string;
  cwd: string;
  /** Pass -e <extension path> so the child inherits this extension's tools in dev. */
  extensionPath?: string;
  model?: string;
  onUpdate?: (partial: { lines: number; lastText?: string }) => void;
  signal?: AbortSignal;
  /** Kill after N ms (0 = no timeout). */
  timeoutMs?: number;
}

/** Resolve how to invoke pi: re-exec the running script, else `pi` on PATH. */
export function getPiInvocation(): { command: string; baseArgs: string[] } {
  const script = process.argv[1];
  if (script && process.execPath) {
    return { command: process.execPath, baseArgs: [script] };
  }
  return { command: "pi", baseArgs: [] };
}

/** Default extension path (this package's entrypoint) for -e inheritance. */
export function defaultExtensionPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "index.ts");
}

/** Parse one JSONL stdout line from `pi --mode json` (pure, testable). */
export function parseAgentJsonLine(line: string): { type?: string; text?: string } | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type : undefined;
    let text: string | undefined;
    // message_end events carry the full message; extract assistant text parts.
    const msg = obj.message as { role?: string; content?: unknown } | undefined;
    if (type === "message_end" && msg?.role === "assistant" && Array.isArray(msg.content)) {
      const parts = (msg.content as Array<{ type?: string; text?: string }>)
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string);
      if (parts.length > 0) text = parts.join("\n");
    }
    return { type, text };
  } catch {
    return null;
  }
}

/**
 * Run a subagent to completion. Never throws for agent failure — the result
 * carries exitCode/error (the caller decides what failure means).
 */
export async function spawnSubagent(opts: SubagentOptions): Promise<SubagentResult> {
  const { command, baseArgs } = getPiInvocation();
  const args = [...baseArgs, "--mode", "json", "-p", "--no-session"];
  const extPath = opts.extensionPath ?? defaultExtensionPath();
  args.push("-e", extPath);
  if (opts.model) args.push("--model", opts.model);
  args.push(`Task: ${opts.prompt}`);

  return new Promise<SubagentResult>((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let lastText: string | undefined;
    let stderrTail = "";
    let lines = 0;
    let buffer = "";
    let settled = false;
    let killedByUs = false;

    const finish = (result: SubagentResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let timedOut = false;
    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killedByUs = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 5000).unref();
          }, opts.timeoutMs)
        : undefined;

    opts.signal?.addEventListener("abort", () => {
      killedByUs = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    });

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        lines += 1;
        const parsed = parseAgentJsonLine(line);
        if (parsed?.text) lastText = parsed.text;
        if (lines % 10 === 0) opts.onUpdate?.({ lines, lastText });
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
    });
    child.on("error", (err) => {
      const hint =
        /ENOENT/i.test(err.message)
          ? `${err.message} — is pi on PATH / was the parent started as a normal pi process?`
          : err.message;
      finish({ text: lastText ?? "", exitCode: null, aborted: killedByUs, error: hint });
    });
    child.on("close", (code) => {
      let error: string | undefined;
      if (timedOut) {
        const mins = opts.timeoutMs ? Math.round(opts.timeoutMs / 60000) : "?";
        error = `subagent timed out after ${mins}m (work.timeoutMs) — raise work.timeoutMs in .pi/cards.json or work a single card`;
      } else if (killedByUs) {
        error = stderrTail.trim() || "subagent aborted";
      } else if (code !== 0) {
        error = stderrTail.trim() || `pi exited ${code}`;
      }
      finish({
        text: lastText ?? "",
        exitCode: code,
        aborted: killedByUs,
        error,
      });
    });
  });
}
