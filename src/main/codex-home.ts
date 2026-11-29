import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const ISOLATED_CODEX_HOME_SEGMENTS = ["provider-homes", "codex"] as const;

export function isolatedCodexHomePath(userData: string): string {
  return join(userData, ...ISOLATED_CODEX_HOME_SEGMENTS);
}

export function ensureIsolatedCodexHome(userData: string, environment: NodeJS.ProcessEnv = process.env): string {
  const existing = environment.CODEX_HOME?.trim();
  if (existing) return existing;
  const target = isolatedCodexHomePath(userData);
  mkdirSync(target, { recursive: true });
  environment.CODEX_HOME = target;
  return target;
}
