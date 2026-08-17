// /runners (P3.1): compact text status + control verbs over the in-process
// registry. Rich *viewing* lives in the standalone Go inspector
// (`/cards work --inspect`); durable run state lives on the card
// (docs/run-log.md). This surface is deliberately small: list what this pi
// process is running, and control it.
//
//   /runners                     list runs (this session) + inspector hint
//   /runners cancel <id|all>     cancel a run (SIGTERM after RPC abort)
//   /runners pause <id>          SIGSTOP the subagent
//   /runners resume <id>         SIGCONT the subagent
//   /runners steer <id> <text…>  steer an RPC subagent
//
// <id> is a card short-id (8 hex), a run_… registry id, or a pr_… run id.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { runners } from "./runner-registry.ts";
import type { RunnerSnapshot } from "./runner-types.ts";

function findRun(idish: string): RunnerSnapshot | undefined {
  const all = runners.list();
  return all.find(
    (r) =>
      r.id === idish ||
      r.runId === idish ||
      r.shortId === idish ||
      r.cardId === idish ||
      r.cardId === `card_${idish}`,
  );
}

function emitText(pi: ExtensionAPI, ctx: ExtensionCommandContext, text: string): void {
  if (ctx.hasUI) {
    pi.sendMessage({ customType: "cards-text", content: text, display: true });
  } else {
    console.log(text);
  }
}

function notify(ctx: ExtensionCommandContext, msg: string, kind: "info" | "warning" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(msg, kind);
  else console.log(msg);
}

function summary(): string {
  const all = runners.list();
  const lines: string[] = [];
  if (all.length === 0) {
    lines.push("cards: no runners this session. Start work with /work <id> or /work --todo.");
  } else {
    lines.push(`cards runners (${all.length} this session)`);
    for (const r of all) {
      lines.push(runners.formatRunnerLine(r) + (r.runId ? `  run=${r.runId}` : ""));
      for (const a of r.activity.slice(-2)) lines.push(`    ${a}`);
      if (r.error) lines.push(`    error: ${r.error}`);
    }
    lines.push("");
    lines.push("control: /runners cancel <id|all> · pause <id> · resume <id> · steer <id> <msg>");
  }
  lines.push("rich live view: /cards work --inspect (or pi-cards-inspector --url <server>)");
  return lines.join("\n");
}

export async function runnersCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const verb = parts[0] ?? "";

  if (verb === "") {
    emitText(pi, ctx, summary());
    return;
  }

  if (verb === "cancel" && parts[1] === "all") {
    const n = runners.cancelAll();
    notify(ctx, `cards: cancelled ${n} runner(s)`, n > 0 ? "warning" : "info");
    return;
  }

  const target = parts[1] ? findRun(parts[1]) : undefined;
  if (!target) {
    notify(
      ctx,
      `cards: usage /runners [cancel <id|all> | pause <id> | resume <id> | steer <id> <msg>] — ids from /runners`,
      "warning",
    );
    return;
  }

  switch (verb) {
    case "cancel":
      notify(
        ctx,
        runners.cancel(target.id)
          ? `cards: cancel → #${target.shortId}`
          : `cards: #${target.shortId} is not cancellable (already terminal?)`,
        "warning",
      );
      return;
    case "pause":
      notify(
        ctx,
        runners.pause(target.id)
          ? `cards: paused #${target.shortId} (SIGSTOP)`
          : `cards: pause not available for #${target.shortId}`,
        "info",
      );
      return;
    case "resume":
      notify(
        ctx,
        runners.resume(target.id)
          ? `cards: resumed #${target.shortId}`
          : `cards: #${target.shortId} is not paused`,
        "info",
      );
      return;
    case "steer": {
      const msg = parts.slice(2).join(" ").trim();
      if (!msg) {
        notify(ctx, "cards: steer needs a message: /runners steer <id> <text…>", "warning");
        return;
      }
      if (!target.canSteer) {
        notify(ctx, `cards: #${target.shortId} is not steerable (print-json child)`, "warning");
        return;
      }
      const ok = await runners.steer(target.id, msg);
      notify(ctx, ok ? `cards: steered #${target.shortId}` : "cards: steer failed", ok ? "info" : "error");
      return;
    }
    default:
      notify(ctx, `cards: unknown /runners verb "${verb}"`, "warning");
  }
}

export function registerRunnersCommand(pi: ExtensionAPI): void {
  const completions = (prefix: string): AutocompleteItem[] | null => {
    const items: AutocompleteItem[] = [
      { value: "cancel", label: "cancel", description: "cancel a run (or: cancel all)" },
      { value: "pause", label: "pause", description: "SIGSTOP a run" },
      { value: "resume", label: "resume", description: "SIGCONT a run" },
      { value: "steer", label: "steer", description: "steer an RPC subagent" },
      ...runners.list().map((r) => ({
        value: r.shortId,
        label: `#${r.shortId}`,
        description: r.title,
      })),
    ].filter((i) => i.value.startsWith(prefix));
    return items.length > 0 ? items : null;
  };
  pi.registerCommand("runners", {
    description:
      "Runs in this session: /runners | cancel <id|all> | pause/resume <id> | steer <id> <msg>  (rich view: /cards work --inspect)",
    getArgumentCompletions: completions,
    handler: (args, ctx) => runnersCommand(pi, args, ctx),
  });
  // Aliases — both spellings, so a near-miss never falls through to the LLM.
  for (const alias of ["cards-runners", "cards-runner"]) {
    pi.registerCommand(alias, {
      description: "Alias of /runners",
      getArgumentCompletions: completions,
      handler: (args, ctx) => runnersCommand(pi, args, ctx),
    });
  }
}
