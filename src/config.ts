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
  work?: { batchLimit?: number; autoDone?: boolean };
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
  return { ...(user as CardsConfig), ...(project as CardsConfig) };
}
