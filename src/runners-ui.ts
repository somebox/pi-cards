// Interactive /runners overlay: list live card-work subagents, dive into
// one, cancel / pause / resume / steer. Text fallback for non-TUI modes.
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, matchesKey } from "@earendil-works/pi-tui";
import { runners } from "./runner-registry.ts";
import { formatDuration, truncActivity, type RunnerSnapshot } from "./runner-types.ts";

type Mode = "list" | "detail" | "steer";

function palette(theme: Theme) {
  return {
    accent: (s: string) => theme.fg("accent", s),
    dim: (s: string) => theme.fg("dim", s),
    muted: (s: string) => theme.fg("muted", s),
    green: (s: string) => theme.fg("success", s),
    warn: (s: string) => theme.fg("warning", s),
    bold: (s: string) => theme.bold(s),
  };
}

class RunnersComponent {
  private mode: Mode = "list";
  private cursor = 0;
  private detailId?: string;
  private steerBuf = "";
  private unsub: () => void;
  private disposed = false;
  private readonly p: ReturnType<typeof palette>;
  private readonly invalidateFn: () => void;
  private readonly done: (v: null) => void;
  private readonly ctx: ExtensionCommandContext;
  private readonly tick: ReturnType<typeof setInterval>;

  constructor(
    theme: Theme,
    invalidateFn: () => void,
    done: (v: null) => void,
    ctx: ExtensionCommandContext,
  ) {
    this.p = palette(theme);
    this.invalidateFn = invalidateFn;
    this.done = done;
    this.ctx = ctx;
    this.unsub = runners.onChange(() => {
      if (!this.disposed) this.invalidateFn();
    });
    this.tick = setInterval(() => {
      if (!this.disposed) this.invalidateFn();
    }, 1000);
  }

  invalidate(): void {
    this.invalidateFn();
  }

  dispose(): void {
    this.disposed = true;
    this.unsub();
    clearInterval(this.tick);
  }

  private items(): RunnerSnapshot[] {
    return runners.list();
  }

  private selected(): RunnerSnapshot | undefined {
    if (this.mode === "detail" || this.mode === "steer") {
      return this.detailId ? runners.snapshot(this.detailId) : undefined;
    }
    const items = this.items();
    if (items.length === 0) return undefined;
    this.cursor = Math.max(0, Math.min(this.cursor, items.length - 1));
    return items[this.cursor];
  }

  render(width: number): string[] {
    const w = Math.max(40, width);
    const items = this.items();
    const lines: string[] = [];
    lines.push(this.p.bold(this.p.accent("cards runners")) + this.p.dim(`  ${items.length} total`));
    lines.push(this.p.dim("─".repeat(Math.min(w, 72))));

    if (this.mode === "steer") {
      const s = this.selected();
      lines.push(this.p.accent(`steer → #${s?.shortId ?? "?"} ${truncActivity(s?.title ?? "", 40)}`));
      lines.push("");
      lines.push(this.p.dim("message:") + " " + this.steerBuf + this.p.accent("▏"));
      lines.push("");
      lines.push(this.p.dim("enter send · esc cancel"));
      return lines;
    }

    if (this.mode === "detail") {
      const s = this.selected();
      if (!s) {
        lines.push(this.p.warn("(runner gone)"));
        lines.push(this.p.dim("esc back"));
        return lines;
      }
      const phase = s.paused ? "paused" : s.phase;
      lines.push(
        `${this.mark(s)} ${this.p.bold("#" + s.shortId)}  ${truncActivity(s.title, Math.max(20, w - 30))}`,
      );
      lines.push(
        this.p.dim(
          `${phase} · ${formatDuration(Date.now() - s.startedAt)} · ${s.eventCount} events · ${s.toolCount} tools · turn ${s.turnCount}` +
            (s.batchIndex != null ? ` · batch ${s.batchIndex}/${s.batchTotal}` : "") +
            (s.pid != null ? ` · pid ${s.pid}` : ""),
        ),
      );
      if (s.currentTool) lines.push(this.p.accent(`tool  ${s.currentTool}`));
      if (s.lastText) {
        lines.push(this.p.dim("last  ") + truncActivity(s.lastText, w - 8));
      }
      if (s.error) lines.push(this.p.warn(`error ${s.error}`));
      if (s.summary && (s.phase === "done" || s.phase === "failed")) {
        lines.push(this.p.dim("sum   ") + truncActivity(s.summary, w - 8));
      }
      lines.push("");
      lines.push(this.p.dim("activity"));
      const act = s.activity.length > 0 ? s.activity : ["(waiting for events…)"];
      for (const a of act.slice(-10)) {
        lines.push("  " + this.p.muted(truncActivity(a, w - 4)));
      }
      lines.push("");
      const caps = [
        "x/c cancel",
        s.canPause ? (s.paused ? "p resume" : "p pause") : null,
        s.canSteer ? "s steer" : "s steer(n/a)",
        "esc back",
      ].filter(Boolean);
      lines.push(this.p.dim(caps.join(" · ")));
      return lines;
    }

    if (items.length === 0) {
      lines.push(this.p.muted("No runners right now."));
      lines.push(this.p.dim("Start work with /work <id> or /work --todo"));
      lines.push("");
      lines.push(this.p.dim("q/esc close"));
      return lines;
    }

    items.forEach((r, i) => {
      const sel = i === this.cursor;
      const prefix = sel ? this.p.accent("› ") : "  ";
      const batch =
        r.batchIndex != null && r.batchTotal != null
          ? this.p.dim(` [${r.batchIndex}/${r.batchTotal}]`)
          : "";
      const phase = r.paused ? "paused" : r.phase;
      const line =
        `${this.mark(r)} #${r.shortId}${batch} ${truncActivity(r.title, 36)} · ${phase} · ${formatDuration(Date.now() - r.startedAt)} · ${r.eventCount}ev`;
      lines.push(prefix + (sel ? this.p.bold(line) : line));
      if (sel) {
        for (const a of r.activity.slice(-2)) {
          lines.push(this.p.dim(`    · ${truncActivity(a, w - 6)}`));
        }
      }
    });
    lines.push("");
    lines.push(
      this.p.dim("j/k nav · enter detail · x cancel · X cancel-all · p pause/res · s steer · q/esc close"),
    );
    return lines;
  }

  private mark(r: RunnerSnapshot): string {
    if (r.paused) return this.p.warn("‖");
    if (r.phase === "done") return this.p.green("✓");
    if (r.phase === "failed" || r.phase === "cancelled") return this.p.warn("✗");
    return this.p.accent("●");
  }

  handleInput(data: string): void {
    if (this.mode === "steer") {
      this.handleSteerInput(data);
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "q") || data === "\u0003") {
      if (this.mode === "detail") {
        this.mode = "list";
        this.detailId = undefined;
        this.invalidateFn();
        return;
      }
      this.done(null);
      return;
    }
    if (this.mode === "detail") {
      this.handleDetailKey(data);
      return;
    }
    this.handleListKey(data);
  }

  private handleListKey(data: string): void {
    const items = this.items();
    if (matchesKey(data, "j") || matchesKey(data, "down")) {
      this.cursor = Math.min(Math.max(items.length - 1, 0), this.cursor + 1);
      this.invalidateFn();
      return;
    }
    if (matchesKey(data, "k") || matchesKey(data, "up")) {
      this.cursor = Math.max(0, this.cursor - 1);
      this.invalidateFn();
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "l")) {
      const s = this.selected();
      if (!s) return;
      this.detailId = s.id;
      this.mode = "detail";
      this.invalidateFn();
      return;
    }
    if (data === "x" || data === "c") {
      const s = this.selected();
      if (s) {
        runners.cancel(s.id);
        this.ctx.ui.notify(`cancel → #${s.shortId}`, "warning");
      }
      return;
    }
    if (data === "X") {
      const n = runners.cancelAll();
      this.ctx.ui.notify(`cancelled ${n} runner(s)`, "warning");
      return;
    }
    if (data === "p") {
      const s = this.selected();
      if (!s) return;
      if (s.paused) runners.resume(s.id);
      else if (s.canPause) runners.pause(s.id);
      else this.ctx.ui.notify("pause not available for this runner", "warning");
      return;
    }
    if (data === "s") {
      const s = this.selected();
      if (!s) return;
      if (!s.canSteer) {
        this.ctx.ui.notify("steer needs an RPC subagent (this one is print-json)", "warning");
        return;
      }
      this.detailId = s.id;
      this.steerBuf = "";
      this.mode = "steer";
      this.invalidateFn();
    }
  }

  private handleDetailKey(data: string): void {
    const s = this.selected();
    if (!s) {
      this.mode = "list";
      this.invalidateFn();
      return;
    }
    if (data === "x" || data === "c") {
      runners.cancel(s.id);
      this.ctx.ui.notify(`cancel → #${s.shortId}`, "warning");
      return;
    }
    if (data === "p") {
      if (s.paused) runners.resume(s.id);
      else if (s.canPause) runners.pause(s.id);
      else this.ctx.ui.notify("pause not available", "warning");
      return;
    }
    if (data === "s") {
      if (!s.canSteer) {
        this.ctx.ui.notify("steer not available for this runner", "warning");
        return;
      }
      this.steerBuf = "";
      this.mode = "steer";
      this.invalidateFn();
    }
  }

  private handleSteerInput(data: string): void {
    if (matchesKey(data, "escape") || data === "\u0003") {
      this.mode = this.detailId ? "detail" : "list";
      this.steerBuf = "";
      this.invalidateFn();
      return;
    }
    if (matchesKey(data, "enter")) {
      const msg = this.steerBuf.trim();
      const id = this.detailId;
      this.mode = id ? "detail" : "list";
      this.steerBuf = "";
      this.invalidateFn();
      if (msg && id) {
        void runners.steer(id, msg).then((ok) => {
          this.ctx.ui.notify(
            ok ? `steered: ${truncActivity(msg, 40)}` : "steer failed",
            ok ? "info" : "error",
          );
        });
      }
      return;
    }
    if (matchesKey(data, "backspace") || data === "\u007f" || data === "\b") {
      this.steerBuf = this.steerBuf.slice(0, -1);
      this.invalidateFn();
      return;
    }
    const printable = decodeKittyPrintable(data) ?? data;
    if (
      printable &&
      !printable.startsWith("\u001b") &&
      printable !== "\r" &&
      printable !== "\n"
    ) {
      const clean = printable.replace(/[\x00-\x1f]/g, "");
      if (clean) {
        this.steerBuf += clean;
        this.invalidateFn();
      }
    }
  }
}

/** Open the runners inspector (TUI overlay) or print a text dump. */
export async function openRunners(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    const text = runners.formatText();
    if (ctx.mode !== "print") {
      pi.sendMessage({ customType: "cards-text", content: text, display: true });
    } else {
      console.log(text);
    }
    return;
  }
  await ctx.ui.custom(
    (_tui, theme, _kb, done) => {
      const component = new RunnersComponent(
        theme,
        () => _tui.requestRender(),
        done,
        ctx,
      );
      return component as unknown as import("@earendil-works/pi-tui").Component & {
        dispose?(): void;
      };
    },
    {
      overlay: true,
      overlayOptions: {
        width: 72,
        maxHeight: "80%",
        anchor: "center",
        margin: 1,
      },
    },
  );
}

export function registerRunnersCommand(pi: ExtensionAPI): void {
  pi.registerCommand("runners", {
    description: "Inspect live card-work subagents: list, detail, cancel/pause/steer",
    handler: async (_args, ctx) => {
      await openRunners(pi, ctx);
    },
  });
  pi.registerCommand("cards-runners", {
    description: "Alias of /runners",
    handler: async (_args, ctx) => {
      await openRunners(pi, ctx);
    },
  });
}
