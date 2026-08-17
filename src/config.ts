// Extension configuration (spec §7): ~/.pi/agent/cards.json (user) then
// <cwd>/.pi/cards.json (project wins). Card 4 adds env overrides + defaults.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface CardsConfig {
  workspace?: string;
  url?: string;
  actor?: string;
  actorSuffix?: string;
  board?: string;
  autoExport?: "off" | "shutdown" | "idle";
  worklogOnTurn?: boolean;
  work?: {
    batchLimit?: number;
    autoDone?: boolean;
    /** Kill a stuck subagent after N ms (0 = no timeout). Default 20 min. */
    timeoutMs?: number;
    /** Min ms between run-progress publishes to the card (default 20s). */
    publishFloorMs?: number;
  };
  sync?: { markdown?: boolean; markdownFile?: string; markdownCommand?: string };
}

function readJsonFile(p: string): Record<string, unknown> {
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("top-level value must be an object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(`invalid JSON in ${p}: ${(err as Error).message}`);
  }
}

/** User config path: ~/.pi/agent/cards.json. */
export function userConfigPath(): string {
  return path.join(homedir(), ".pi", "agent", "cards.json");
}

/** Project config path: <cwd>/.pi/cards.json. */
export function projectConfigPath(cwd: string): string {
  return path.join(cwd, ".pi", "cards.json");
}

/** Load user then project config; project keys win (shallow merge). */
export function loadConfig(cwd: string): CardsConfig {
  const user = readJsonFile(userConfigPath());
  const project = readJsonFile(projectConfigPath(cwd));
  return withDefaults({ ...(user as CardsConfig), ...(project as CardsConfig) });
}

/** Spec §7 defaults (env overrides are applied in resolve.ts chains). */
export function withDefaults(cfg: CardsConfig): CardsConfig {
  return {
    ...cfg,
    autoExport: cfg.autoExport ?? "off",
    worklogOnTurn: cfg.worklogOnTurn ?? false,
    work: {
      batchLimit: cfg.work?.batchLimit ?? 3,
      autoDone: cfg.work?.autoDone ?? false,
      timeoutMs: cfg.work?.timeoutMs ?? 20 * 60 * 1000,
      publishFloorMs: cfg.work?.publishFloorMs ?? 20_000,
    },
    sync: {
      markdown: cfg.sync?.markdown ?? true,
      markdownFile: cfg.sync?.markdownFile,
      markdownCommand: cfg.sync?.markdownCommand,
    },
  };
}
