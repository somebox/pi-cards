// Subagent spawning (spec §6.5, open question #3): one isolated function so
// the mechanism can move (built-in Agent tool vs `pi -p` exec) without
// touching the execution flow.
//
// Default mechanism: `pi --mode rpc --no-session` with a stdin command channel
// so the parent can abort/steer. Falls back to `pi --mode json -p` when rpc
// is unavailable. Progress is richer than "every 10 lines" — tool starts/ends
// and assistant text stream into onUpdate immediately.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  summarizeToolArgs,
  truncActivity,
  type RunnerPhase,
  type RunnerProgressEvent,
  type SpawnProgress,
} from "./runner-types.ts";

export interface SubagentResult {
  /** Last assistant text (the agent's final answer/summary). */
  text: string;
  exitCode: number | null;
  /** True when aborted via signal / cancel(). */
  aborted: boolean;
  /** Set when the process failed to spawn or exited non-zero. */
  error?: string;
}

export interface SubagentHandle {
  pid?: number;
  /** True when stdin RPC channel is live (steer/abort work). */
  rpc: boolean;
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  steer: (message: string) => Promise<void>;
}

export interface SubagentOptions {
  prompt: string;
  cwd: string;
  /** Pass -e <extension path> so the child inherits this extension's tools in dev. */
  extensionPath?: string;
  model?: string;
  onUpdate?: (partial: SpawnProgress) => void;
  signal?: AbortSignal;
  /** Kill after N ms (0 = no timeout). */
  timeoutMs?: number;
  /** Prefer RPC (controllable). Default true. */
  rpc?: boolean;
  /** Receives the live handle as soon as the child is spawned. */
  onHandle?: (handle: SubagentHandle) => void;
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

export interface ParsedAgentEvent {
  type?: string;
  text?: string;
  stopReason?: string;
  errorMessage?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  argsSummary?: string;
  /** Structured progress kind when mappable. */
  kind?: RunnerProgressEvent["kind"];
  phase?: RunnerPhase;
}

/**
 * Parse one JSONL stdout line from `pi --mode json|rpc` (pure, testable).
 * Extracts assistant text, tool lifecycle, and phase hints.
 */
export function parseAgentJsonLine(line: string): ParsedAgentEvent | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = typeof obj.type === "string" ? obj.type : undefined;

  // Ignore RPC command acks — not agent activity.
  if (type === "response") return { type };

  let text: string | undefined;
  let toolName: string | undefined;
  let toolCallId: string | undefined;
  let isError: boolean | undefined;
  let argsSummary: string | undefined;
  let kind: RunnerProgressEvent["kind"] | undefined;
  let phase: RunnerPhase | undefined;

  const msg = obj.message as {
    role?: string;
    content?: unknown;
    stopReason?: string;
    errorMessage?: string;
  } | undefined;
  const stopReason = typeof msg?.stopReason === "string" ? msg.stopReason : undefined;
  const errorMessage = typeof msg?.errorMessage === "string" ? msg.errorMessage : undefined;

  // Streaming text deltas (nested under assistantMessageEvent). Prefer the
  // delta over message_update.message, which is the cumulative message and
  // would otherwise duplicate text as successive updates are appended.
  const ame = obj.assistantMessageEvent as { type?: string; delta?: string } | undefined;
  if (type === "message_update" && ame?.type === "text_delta" && typeof ame.delta === "string") {
    text = ame.delta;
    kind = "message_update";
    phase = "responding";
  }

  if (
    !text &&
    (type === "message_end" || type === "message_update") &&
    msg?.role === "assistant" &&
    Array.isArray(msg.content)
  ) {
    const parts = (msg.content as Array<{ type?: string; text?: string }>)
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string);
    if (parts.length > 0) text = parts.join("\n");
    kind = type === "message_end" ? "message_end" : "message_update";
    phase = "responding";
  }
  if (
    type === "message_end" &&
    msg?.role === "assistant" &&
    (stopReason === "error" || stopReason === "aborted")
  ) {
    isError = true;
  }

  if (type === "tool_execution_start") {
    toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
    toolCallId = typeof obj.toolCallId === "string" ? obj.toolCallId : undefined;
    argsSummary = summarizeToolArgs(toolName, obj.args);
    kind = "tool_start";
    phase = "tool";
    text = argsSummary;
  } else if (type === "tool_execution_update") {
    toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
    toolCallId = typeof obj.toolCallId === "string" ? obj.toolCallId : undefined;
    kind = "tool_update";
    phase = "tool";
  } else if (type === "tool_execution_end") {
    toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
    toolCallId = typeof obj.toolCallId === "string" ? obj.toolCallId : undefined;
    isError = Boolean(obj.isError);
    kind = "tool_end";
    phase = "thinking";
    text = toolName;
  } else if (type === "agent_start") {
    kind = "agent_start";
    phase = "thinking";
  } else if (type === "agent_end") {
    kind = "agent_end";
  } else if (type === "agent_settled") {
    kind = "agent_settled";
  } else if (type === "turn_start") {
    kind = "turn_start";
    phase = "thinking";
  } else if (type === "turn_end") {
    kind = "turn_end";
    // Pull assistant text from turn_end.message when present.
    if (!text && msg?.role === "assistant" && Array.isArray(msg.content)) {
      const parts = (msg.content as Array<{ type?: string; text?: string }>)
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string);
      if (parts.length > 0) text = parts.join("\n");
    }
  }

  return {
    type,
    text,
    stopReason,
    errorMessage,
    toolName,
    toolCallId,
    isError,
    argsSummary,
    kind,
    phase,
  };
}

/** Mutable progress accumulator — pure updates for tests. */
export interface ProgressState {
  lines: number;
  lastText?: string;
  phase: RunnerPhase;
  toolName?: string;
  toolCount: number;
  turnCount: number;
  activity: string[];
  seq: number;
}

export function createProgressState(): ProgressState {
  return { lines: 0, phase: "spawning", toolCount: 0, turnCount: 0, activity: [], seq: 0 };
}

export function applyParsedEvent(
  state: ProgressState,
  parsed: ParsedAgentEvent,
): { state: ProgressState; progress: SpawnProgress; notify: boolean } {
  state.lines += 1;
  state.seq += 1;
  let notify = false;

  if (parsed.text && parsed.kind !== "tool_end") {
    // For message_update deltas, keep growing lastText; for ends, replace.
    if (parsed.kind === "message_update" && parsed.text.length < 40 && state.lastText) {
      state.lastText = truncActivity((state.lastText + parsed.text).slice(-400), 200);
    } else if (parsed.text.trim()) {
      state.lastText = parsed.text.trim();
    }
  }
  if (parsed.phase) state.phase = parsed.phase;
  if (parsed.toolName && parsed.kind === "tool_start") {
    state.toolName = parsed.toolName;
    state.toolCount += 1;
    notify = true;
  }
  if (parsed.kind === "tool_end") {
    state.toolName = undefined;
    notify = true;
  }
  if (parsed.kind === "turn_start") {
    state.turnCount += 1;
    notify = true;
  }
  if (parsed.kind === "agent_start" || parsed.kind === "agent_end" || parsed.kind === "agent_settled") {
    notify = true;
  }
  if (parsed.kind === "message_end" && parsed.text) notify = true;

  // Throttle pure text deltas: every 8 lines if nothing else interesting.
  if (!notify && state.lines % 8 === 0) notify = true;
  // Always notify on first events.
  if (state.lines <= 3) notify = true;

  const event: RunnerProgressEvent | undefined = parsed.kind
    ? {
        kind: parsed.kind,
        seq: state.seq,
        at: Date.now(),
        toolName: parsed.toolName,
        toolCallId: parsed.toolCallId,
        isError: parsed.isError,
        text:
          parsed.argsSummary ??
          (parsed.errorMessage
            ? truncActivity(parsed.errorMessage, 80)
            : parsed.text
              ? truncActivity(parsed.text, 80)
              : undefined),
      }
    : undefined;

  const progress: SpawnProgress = {
    lines: state.lines,
    lastText: state.lastText,
    event,
    phase: state.phase,
    toolName: state.toolName,
    toolCount: state.toolCount,
    turnCount: state.turnCount,
    activity: state.activity,
  };
  return { state, progress, notify };
}

/**
 * Run a subagent to completion. Never throws for agent failure — the result
 * carries exitCode/error (the caller decides what failure means).
 */
export async function spawnSubagent(opts: SubagentOptions): Promise<SubagentResult> {
  if (opts.signal?.aborted) {
    return {
      text: "",
      exitCode: null,
      aborted: true,
      error: "subagent aborted before spawn",
    };
  }
  const preferRpc = opts.rpc !== false;
  if (preferRpc) {
    try {
      const result = await spawnRpc(opts);
      if (!isRpcUnavailableError(result.error)) return result;
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (!isRpcUnavailableError(msg)) {
        return { text: "", exitCode: null, aborted: false, error: msg };
      }
    }
  }
  return spawnPrintJson(opts);
}

/** True only for CLI-version errors where print-json is a valid fallback. */
export function isRpcUnavailableError(message: string | undefined): boolean {
  if (!message) return false;
  return (
    /unknown\s+(?:output\s+)?mode.{0,30}rpc/i.test(message) ||
    /invalid.{0,40}(?:mode|value).{0,30}rpc/i.test(message) ||
    /rpc.{0,20}(?:unavailable|not available|unsupported)/i.test(message)
  );
}

function buildExtArgs(opts: SubagentOptions): string[] {
  const extPath = opts.extensionPath ?? defaultExtensionPath();
  const args = ["-e", extPath];
  if (opts.model) args.push("--model", opts.model);
  return args;
}

type KillableChild = {
  pid?: number;
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

function makeKill(child: KillableChild, processGroup: boolean): {
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  cleanup: () => void;
  flag: { killedByUs: boolean; timedOut: boolean };
} {
  const flag = { killedByUs: false, timedOut: false };
  let killTimer: NodeJS.Timeout | undefined;
  const sendSignal = (signal: NodeJS.Signals): boolean => {
    if (processGroup && child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        // Fall back to the direct child if the process group is already gone.
      }
    }
    return child.kill(signal);
  };
  const cancel = () => {
    flag.killedByUs = true;
    try {
      // Resume first so a paused child can receive SIGTERM.
      sendSignal("SIGCONT");
    } catch {
      /* already dead */
    }
    sendSignal("SIGTERM");
    if (!killTimer) {
      killTimer = setTimeout(() => {
        killTimer = undefined;
        sendSignal("SIGKILL");
      }, 5000);
      killTimer.unref();
    }
  };
  const pause = () => {
    sendSignal("SIGSTOP");
  };
  const resume = () => {
    sendSignal("SIGCONT");
  };
  const cleanup = () => {
    if (!killTimer) return;
    clearTimeout(killTimer);
    killTimer = undefined;
    // The direct child exited; immediately clean up any process-group members
    // that ignored SIGTERM rather than risking a recycled group id later.
    sendSignal("SIGKILL");
  };
  return { cancel, pause, resume, cleanup, flag };
}

async function spawnRpc(opts: SubagentOptions): Promise<SubagentResult> {
  const { command, baseArgs } = getPiInvocation();
  const args = [...baseArgs, "--mode", "rpc", "--no-session", ...buildExtArgs(opts)];

  return new Promise<SubagentResult>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
        detached: process.platform !== "win32",
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      reject(err);
      return;
    }

    const { cancel, pause, resume, cleanup, flag } = makeKill(
      child,
      process.platform !== "win32",
    );
    const pendingSteers = new Map<
      string,
      { resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
    >();
    let reqCounter = 0;
    const nextId = () => {
      reqCounter += 1;
      return `cards-${reqCounter}`;
    };

    const send = (payload: Record<string, unknown>): void => {
      if (!child.stdin.writable) throw new Error("rpc stdin closed");
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const steer = (message: string): Promise<void> =>
      new Promise<void>((res, rej) => {
        const id = nextId();
        const timer = setTimeout(() => {
          pendingSteers.delete(id);
          rej(new Error("steer timed out"));
        }, 8000);
        pendingSteers.set(id, { resolve: res, reject: rej, timer });
        try {
          send({ id, type: "steer", message });
        } catch (err) {
          clearTimeout(timer);
          pendingSteers.delete(id);
          rej(err as Error);
        }
      });

    const handle: SubagentHandle = {
      pid: child.pid,
      rpc: true,
      cancel: () => {
        try {
          send({ type: "abort" });
        } catch {
          /* fall through to kill */
        }
        cancel();
      },
      pause,
      resume,
      steer,
    };
    opts.onHandle?.(handle);

    const state = createProgressState();
    let lastText: string | undefined;
    let finalAssistantError: string | undefined;
    let stderrTail = "";
    let buffer = "";
    let settled = false;
    const promptId = nextId();

    const finish = (result: SubagentResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      cleanup();
      for (const [, p] of pendingSteers) {
        clearTimeout(p.timer);
        p.reject(new Error("subagent exited"));
      }
      pendingSteers.clear();
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      resolve(result);
    };

    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            flag.timedOut = true;
            handle.cancel();
          }, opts.timeoutMs)
        : undefined;

    const onAbort = () => {
      handle.cancel();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const onLine = (line: string) => {
      const parsed = parseAgentJsonLine(line);
      if (!parsed) return;

      // RPC command responses.
      if (parsed.type === "response") {
        try {
          const obj = JSON.parse(line) as {
            id?: string;
            command?: string;
            success?: boolean;
            error?: string;
          };
          if (obj.id && pendingSteers.has(obj.id)) {
            const p = pendingSteers.get(obj.id)!;
            clearTimeout(p.timer);
            pendingSteers.delete(obj.id);
            if (obj.success === false) p.reject(new Error(obj.error ?? "steer failed"));
            else p.resolve();
          }
          if (obj.id === promptId && obj.success === false) {
            finish({
              text: lastText ?? "",
              exitCode: null,
              aborted: false,
              error: `rpc prompt failed: ${obj.error ?? "prompt rejected"}`,
            });
          }
        } catch {
          /* ignore */
        }
        return;
      }

      // Headless subagents cannot answer extension dialogs. Cancel interactive
      // requests so an inherited extension cannot stall RPC startup forever.
      if (parsed.type === "extension_ui_request") {
        try {
          const obj = JSON.parse(line) as { id?: string; method?: string };
          if (
            obj.id &&
            obj.method &&
            ["select", "confirm", "input", "editor"].includes(obj.method)
          ) {
            send({ type: "extension_ui_response", id: obj.id, cancelled: true });
          }
        } catch {
          /* ignore malformed extension requests */
        }
        return;
      }

      const { progress, notify } = applyParsedEvent(state, parsed);
      if (progress.lastText) lastText = progress.lastText;
      if (parsed.kind === "message_end") {
        finalAssistantError = parsed.isError
          ? parsed.errorMessage ?? `assistant stopped: ${parsed.stopReason ?? "error"}`
          : undefined;
      }
      if (notify) opts.onUpdate?.(progress);

      // RPC stays alive until stdin ends — close it once the agent settles
      // so the child exits cleanly (see pi rpc-mode onInputEnd → shutdown).
      if (parsed.kind === "agent_settled" || parsed.type === "agent_settled") {
        try {
          child.stdin.end();
        } catch {
          /* ignore */
        }
      }
    };

    // Send prompt as soon as stdin is ready — RPC accepts prompt before session events.
    try {
      send({ id: promptId, type: "prompt", message: `Task: ${opts.prompt}` });
      state.phase = "thinking";
      opts.onUpdate?.({
        lines: 0,
        phase: "thinking",
        toolCount: 0,
        turnCount: 0,
      });
    } catch (err) {
      finish({
        text: "",
        exitCode: null,
        aborted: false,
        error: `rpc prompt failed: ${(err as Error).message}`,
      });
      return;
    }

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        onLine(line);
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
      finish({ text: lastText ?? "", exitCode: null, aborted: flag.killedByUs, error: hint });
    });
    child.on("close", (code) => {
      let error: string | undefined;
      if (flag.timedOut) {
        const mins = opts.timeoutMs ? Math.round(opts.timeoutMs / 60000) : "?";
        error = `subagent timed out after ${mins}m (work.timeoutMs) — raise work.timeoutMs in .pi/cards.json or work a single card`;
      } else if (flag.killedByUs) {
        error = stderrTail.trim() || "subagent aborted";
      } else if (code !== 0) {
        // Detect "unknown mode rpc" style failures and surface clearly.
        error = stderrTail.trim() || `pi exited ${code}`;
      } else if (finalAssistantError) {
        error = finalAssistantError;
      }
      finish({
        text: lastText ?? "",
        exitCode: code,
        aborted: flag.killedByUs,
        error,
      });
    });
  });
}

async function spawnPrintJson(opts: SubagentOptions): Promise<SubagentResult> {
  const { command, baseArgs } = getPiInvocation();
  const args = [
    ...baseArgs,
    "--mode",
    "json",
    "-p",
    "--no-session",
    ...buildExtArgs(opts),
    `Task: ${opts.prompt}`,
  ];

  return new Promise<SubagentResult>((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      detached: process.platform !== "win32",
    });

    const { cancel, pause, resume, cleanup, flag } = makeKill(
      child,
      process.platform !== "win32",
    );
    const handle: SubagentHandle = {
      pid: child.pid,
      rpc: false,
      cancel,
      pause,
      resume,
      steer: async () => {
        throw new Error("steer unavailable (print-json subagent has no stdin channel)");
      },
    };
    opts.onHandle?.(handle);

    const state = createProgressState();
    let lastText: string | undefined;
    let finalAssistantError: string | undefined;
    let stderrTail = "";
    let buffer = "";
    let settled = false;

    const finish = (result: SubagentResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      cleanup();
      resolve(result);
    };

    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            flag.timedOut = true;
            cancel();
          }, opts.timeoutMs)
        : undefined;

    const onAbort = () => {
      cancel();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const parsed = parseAgentJsonLine(line);
        if (!parsed) continue;
        const { progress, notify } = applyParsedEvent(state, parsed);
        if (progress.lastText) lastText = progress.lastText;
        if (parsed.kind === "message_end") {
          finalAssistantError = parsed.isError
            ? parsed.errorMessage ?? `assistant stopped: ${parsed.stopReason ?? "error"}`
            : undefined;
        }
        if (notify) opts.onUpdate?.(progress);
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
      finish({ text: lastText ?? "", exitCode: null, aborted: flag.killedByUs, error: hint });
    });
    child.on("close", (code) => {
      let error: string | undefined;
      if (flag.timedOut) {
        const mins = opts.timeoutMs ? Math.round(opts.timeoutMs / 60000) : "?";
        error = `subagent timed out after ${mins}m (work.timeoutMs) — raise work.timeoutMs in .pi/cards.json or work a single card`;
      } else if (flag.killedByUs) {
        error = stderrTail.trim() || "subagent aborted";
      } else if (code !== 0) {
        error = stderrTail.trim() || `pi exited ${code}`;
      } else if (finalAssistantError) {
        error = finalAssistantError;
      }
      finish({
        text: lastText ?? "",
        exitCode: code,
        aborted: flag.killedByUs,
        error,
      });
    });
  });
}
