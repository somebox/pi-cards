// In-process registry of card-work subagent runs. Feeds the multi-line
// work widget and the /runners inspector. One process = one session.
import { shortId } from "./session.ts";
import {
  formatDuration,
  truncActivity,
  type RunnerPhase,
  type RunnerProgressEvent,
  type RunnerSnapshot,
  type SpawnProgress,
} from "./runner-types.ts";

export type RunnerControl = {
  cancel: () => void;
  pause?: () => void;
  resume?: () => void;
  steer?: (message: string) => Promise<void> | void;
};

export interface RunnerHandle {
  id: string;
  cardId: string;
  title: string;
  batchIndex?: number;
  batchTotal?: number;
  control: RunnerControl;
  /** True when steer/pause are real (RPC child), not just kill. */
  controllable: boolean;
}

type Listener = () => void;

interface InternalRun {
  handle: RunnerHandle;
  phase: RunnerPhase;
  stage: string;
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  toolCount: number;
  turnCount: number;
  currentTool?: string;
  activity: string[];
  lastText?: string;
  error?: string;
  summary?: string;
  pid?: number;
  paused: boolean;
  history: string[];
}

const MAX_ACTIVITY = 8;
const MAX_HISTORY = 12;
const RECENT_DONE_MS = 60_000;

class RunnerRegistry {
  private runs = new Map<string, InternalRun>();
  private listeners = new Set<Listener>();
  private seq = 0;
  /** UI bridge: parent sets this so registry can drive footer/widget. */
  private uiBridge?: {
    setStatus?: (key: string, text: string | undefined) => void;
    setWidget?: (key: string, lines: string[] | undefined) => void;
    notify?: (msg: string, level?: "info" | "warning" | "error") => void;
  };
  private widgetKey = "cards-work";
  private statusKey = "cards";
  private idleStatus = "cards";

  setUiBridge(bridge: RunnerRegistry["uiBridge"]): void {
    this.uiBridge = bridge;
  }

  setIdleStatus(text: string): void {
    this.idleStatus = text;
    if (this.active().length === 0) {
      this.uiBridge?.setStatus?.(this.statusKey, text);
    }
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // listener errors must not break work
      }
    }
    this.refreshUi();
  }

  private refreshUi(): void {
    if (!this.uiBridge) return;
    const all = this.list();
    const active = all.filter((r) => !isTerminal(r.phase));
    if (all.length === 0) {
      this.uiBridge.setWidget?.(this.widgetKey, undefined);
      this.uiBridge.setStatus?.(this.statusKey, this.idleStatus);
      return;
    }
    const lines = this.renderWidgetLines(all);
    this.uiBridge.setWidget?.(this.widgetKey, lines);
    if (active.length === 0) {
      this.uiBridge.setStatus?.(this.statusKey, this.idleStatus);
      return;
    }
    // One-line footer: first active runner headline.
    this.uiBridge.setStatus?.(this.statusKey, this.headline(active[0]!));
  }

  private headline(s: RunnerSnapshot): string {
    const batch =
      s.batchIndex != null && s.batchTotal != null
        ? ` ${s.batchIndex}/${s.batchTotal}`
        : "";
    const dur = formatDuration(Date.now() - s.startedAt);
    const phase = s.paused ? "paused" : s.phase;
    const tip = s.currentTool
      ? ` · ${s.currentTool}`
      : s.lastText
        ? ` · ${truncActivity(s.lastText, 36)}`
        : "";
    return `cards · #${s.shortId}${batch} ${phase} ${dur}${tip}`;
  }

  renderWidgetLines(snaps?: RunnerSnapshot[]): string[] {
    const list = snaps ?? this.list();
    const active = list.filter((r) => !isTerminal(r.phase));
    const recent = list.filter((r) => isTerminal(r.phase)).slice(0, 2);
    const out: string[] = [];
    if (active.length === 0 && recent.length === 0) return out;
    out.push(
      active.length > 0
        ? `cards work · ${active.length} running` +
            (recent.length ? ` · ${recent.length} recent` : "") +
            `  (/runners)`
        : `cards work · recent`,
    );
    for (const r of [...active, ...recent].slice(0, 4)) {
      out.push(this.formatRunnerLine(r));
      // Show last 1–2 activity crumbs for the primary runner.
      if (r === active[0] || (active.length === 0 && r === recent[0])) {
        for (const a of r.activity.slice(-2)) {
          out.push(`  · ${a}`);
        }
      }
    }
    return out;
  }

  formatRunnerLine(r: RunnerSnapshot): string {
    const mark = r.paused
      ? "‖"
      : r.phase === "done"
        ? "✓"
        : r.phase === "failed" || r.phase === "cancelled"
          ? "✗"
          : "●";
    const batch =
      r.batchIndex != null && r.batchTotal != null ? ` [${r.batchIndex}/${r.batchTotal}]` : "";
    const dur = formatDuration(Date.now() - r.startedAt);
    const title = truncActivity(r.title, 40);
    const phase = r.paused ? "paused" : r.phase;
    return `${mark} #${r.shortId}${batch} ${title} · ${phase} · ${dur} · ${r.eventCount}ev`;
  }

  start(input: {
    cardId: string;
    title: string;
    batchIndex?: number;
    batchTotal?: number;
    control: RunnerControl;
    controllable?: boolean;
    pid?: number;
  }): string {
    this.seq += 1;
    const id = `run_${Date.now().toString(36)}_${this.seq}`;
    const now = Date.now();
    const run: InternalRun = {
      handle: {
        id,
        cardId: input.cardId,
        title: input.title,
        batchIndex: input.batchIndex,
        batchTotal: input.batchTotal,
        control: input.control,
        controllable: input.controllable ?? false,
      },
      phase: "spawning",
      stage: "spawn",
      startedAt: now,
      updatedAt: now,
      eventCount: 0,
      toolCount: 0,
      turnCount: 0,
      activity: [],
      pid: input.pid,
      paused: false,
      history: [],
    };
    this.runs.set(id, run);
    this.pushActivity(run, `started · ${truncActivity(input.title, 50)}`);
    this.emit();
    return id;
  }

  /** Bind late-arriving control / pid after spawn begins. */
  bind(
    id: string,
    patch: { control?: RunnerControl; controllable?: boolean; pid?: number },
  ): void {
    const run = this.runs.get(id);
    if (!run) return;
    if (patch.control) run.handle.control = patch.control;
    if (patch.controllable != null) run.handle.controllable = patch.controllable;
    if (patch.pid != null) run.pid = patch.pid;
    run.updatedAt = Date.now();
    this.emit();
  }

  setStage(id: string, stage: string, phase?: RunnerPhase, note?: string): void {
    const run = this.runs.get(id);
    if (!run || isTerminal(run.phase)) return;
    run.stage = stage;
    if (phase) run.phase = phase;
    run.updatedAt = Date.now();
    if (note) this.pushActivity(run, note);
    this.emit();
  }

  applyProgress(id: string, p: SpawnProgress): void {
    const run = this.runs.get(id);
    if (!run || isTerminal(run.phase)) return;
    run.eventCount = Math.max(run.eventCount, p.lines);
    run.updatedAt = Date.now();
    if (p.toolCount != null) run.toolCount = p.toolCount;
    if (p.turnCount != null) run.turnCount = p.turnCount;
    if (p.toolName) run.currentTool = p.toolName;
    if (p.phase && !run.paused) run.phase = p.phase;
    if (p.lastText) run.lastText = p.lastText;
    if (p.event) this.noteEvent(run, p.event);
    else if (p.activity) {
      for (const a of p.activity) this.pushActivity(run, a);
    } else if (p.lastText && p.lines % 5 === 0) {
      this.pushActivity(run, truncActivity(p.lastText, 64));
    }
    this.emit();
  }

  private noteEvent(run: InternalRun, ev: RunnerProgressEvent): void {
    let line: string | undefined;
    switch (ev.kind) {
      case "tool_start":
        line = `→ ${ev.text ?? ev.toolName ?? "tool"}`;
        break;
      case "tool_end":
        line = `${ev.isError ? "✗" : "✓"} ${ev.text ?? ev.toolName ?? "tool"}`;
        run.currentTool = undefined;
        break;
      case "turn_start":
        line = `turn ${run.turnCount}`;
        break;
      case "message_end":
        if (ev.text) line = truncActivity(ev.text, 64);
        break;
      case "text":
        if (ev.text) line = truncActivity(ev.text, 64);
        break;
      case "agent_start":
        line = "agent started";
        break;
      case "agent_end":
      case "agent_settled":
        line = "agent settled";
        break;
      default:
        break;
    }
    if (line) this.pushActivity(run, line);
  }

  private pushActivity(run: InternalRun, line: string): void {
    const t = truncActivity(line, 80);
    if (!t) return;
    if (run.activity[run.activity.length - 1] === t) return;
    run.activity.push(t);
    if (run.activity.length > MAX_ACTIVITY) {
      run.activity.splice(0, run.activity.length - MAX_ACTIVITY);
    }
    run.history.push(`${new Date().toISOString().slice(11, 19)} ${t}`);
    if (run.history.length > MAX_HISTORY) {
      run.history.splice(0, run.history.length - MAX_HISTORY);
    }
  }

  finish(
    id: string,
    result: { ok: boolean; error?: string; summary?: string; cancelled?: boolean },
  ): void {
    const run = this.runs.get(id);
    if (!run) return;
    run.phase = result.cancelled ? "cancelled" : result.ok ? "done" : "failed";
    run.paused = false;
    run.error = result.error;
    run.summary = result.summary;
    run.updatedAt = Date.now();
    run.currentTool = undefined;
    this.pushActivity(
      run,
      result.cancelled
        ? "cancelled"
        : result.ok
          ? `done${result.summary ? ` · ${truncActivity(result.summary, 40)}` : ""}`
          : `failed · ${truncActivity(result.error ?? "error", 40)}`,
    );
    this.emit();
    // Keep terminal runs briefly, then drop.
    setTimeout(() => {
      const cur = this.runs.get(id);
      if (cur && isTerminal(cur.phase) && Date.now() - cur.updatedAt >= RECENT_DONE_MS - 50) {
        this.runs.delete(id);
        this.emit();
      }
    }, RECENT_DONE_MS).unref?.();
  }

  snapshot(id: string): RunnerSnapshot | undefined {
    const run = this.runs.get(id);
    return run ? this.toSnapshot(run) : undefined;
  }

  list(): RunnerSnapshot[] {
    return [...this.runs.values()]
      .map((r) => this.toSnapshot(r))
      .sort((a, b) => {
        const at = isTerminal(a.phase) ? 1 : 0;
        const bt = isTerminal(b.phase) ? 1 : 0;
        if (at !== bt) return at - bt;
        return b.startedAt - a.startedAt;
      });
  }

  active(): RunnerSnapshot[] {
    return this.list().filter((r) => !isTerminal(r.phase));
  }

  get(id: string): InternalRun | undefined {
    return this.runs.get(id);
  }

  getByCard(cardId: string): RunnerSnapshot | undefined {
    return this.list().find((r) => r.cardId === cardId && !isTerminal(r.phase));
  }

  cancel(id: string): boolean {
    const run = this.runs.get(id);
    if (!run || isTerminal(run.phase)) return false;
    try {
      run.handle.control.cancel();
    } catch {
      return false;
    }
    this.pushActivity(run, "cancel requested");
    run.updatedAt = Date.now();
    this.emit();
    return true;
  }

  pause(id: string): boolean {
    const run = this.runs.get(id);
    if (!run || isTerminal(run.phase) || run.paused) return false;
    // Pi runs shell tools in their own detached process groups. Pausing only
    // the agent while a tool continues would be misleading and unsafe.
    if (run.currentTool) return false;
    if (!run.handle.control.pause) return false;
    try {
      run.handle.control.pause();
      run.paused = true;
      run.phase = "paused";
      this.pushActivity(run, "paused (SIGSTOP)");
      run.updatedAt = Date.now();
      this.emit();
      return true;
    } catch {
      return false;
    }
  }

  resume(id: string): boolean {
    const run = this.runs.get(id);
    if (!run || !run.paused) return false;
    if (!run.handle.control.resume) return false;
    try {
      run.handle.control.resume();
      run.paused = false;
      run.phase = "thinking";
      this.pushActivity(run, "resumed");
      run.updatedAt = Date.now();
      this.emit();
      return true;
    } catch {
      return false;
    }
  }

  async steer(id: string, message: string): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run || isTerminal(run.phase)) return false;
    if (!run.handle.control.steer) return false;
    try {
      await run.handle.control.steer(message);
      this.pushActivity(run, `steer · ${truncActivity(message, 50)}`);
      run.updatedAt = Date.now();
      this.emit();
      return true;
    } catch {
      return false;
    }
  }

  cancelAll(): number {
    let n = 0;
    for (const r of this.active()) {
      if (this.cancel(r.id)) n += 1;
    }
    return n;
  }

  private toSnapshot(run: InternalRun): RunnerSnapshot {
    return {
      id: run.handle.id,
      cardId: run.handle.cardId,
      title: run.handle.title,
      shortId: shortId(run.handle.cardId),
      batchIndex: run.handle.batchIndex,
      batchTotal: run.handle.batchTotal,
      phase: run.phase,
      stage: run.stage,
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      eventCount: run.eventCount,
      toolCount: run.toolCount,
      turnCount: run.turnCount,
      currentTool: run.currentTool,
      activity: [...run.activity],
      lastText: run.lastText,
      error: run.error,
      summary: run.summary,
      pid: run.pid,
      canSteer: Boolean(run.handle.control.steer) && run.handle.controllable,
      canPause: Boolean(run.handle.control.pause) && !run.currentTool,
      paused: run.paused,
    };
  }

  /** Text dump for non-TUI /runners. */
  formatText(): string {
    const all = this.list();
    if (all.length === 0) return "cards: no runners (active or recent)";
    const lines = [`cards runners (${all.length})`, ""];
    for (const r of all) {
      lines.push(this.formatRunnerLine(r));
      for (const a of r.activity.slice(-3)) lines.push(`    ${a}`);
      if (r.error) lines.push(`    error: ${r.error}`);
      lines.push(
        `    controls: cancel${r.canPause ? " pause/resume" : ""}${r.canSteer ? " steer" : ""}  id=${r.id}`,
      );
      lines.push("");
    }
    return lines.join("\n").trimEnd();
  }
}

function isTerminal(phase: RunnerPhase): boolean {
  return phase === "done" || phase === "failed" || phase === "cancelled";
}

/** Process-wide registry (one pi session). */
export const runners = new RunnerRegistry();

export type { RunnerRegistry };
