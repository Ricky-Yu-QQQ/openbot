import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isBoolean, isDynamicRecord, isNumber, isOneOf, isString } from "@openbot/contracts/runtime-values";
import { Effect } from "effect";
import { SKILL_METADATA_FILE, SKILL_OWNERSHIP_MARKER } from "../home-skills";

export type InstalledSkillOrigin = "local" | "marketplace" | "managed" | "workspace" | "home" | "unknown";

export interface InstalledSkillMetadata {
  readonly skillId: string;
  readonly slug: string;
  readonly revision: number;
  readonly origin: "local" | "marketplace" | "managed";
}

export interface WorkspaceSkillLockEntry {
  readonly skillId: string;
  readonly slug: string;
  readonly name: string;
  readonly version: number;
  readonly enabled: boolean;
  readonly description?: string;
  readonly folders: readonly string[];
}

const STORED_ORIGINS = ["local", "marketplace", "managed"] as const;

export function formatSkillMetadata(meta: InstalledSkillMetadata): string {
  return `${JSON.stringify(meta, null, 2)}\n`;
}

export function parseSkillMetadata(text: string): InstalledSkillMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isDynamicRecord(parsed)) return null;
  const { skillId, slug, revision, origin } = parsed;
  if (
    !isString(skillId) ||
    !skillId.trim() ||
    !isString(slug) ||
    !slug.trim() ||
    !isNumber(revision) ||
    !Number.isInteger(revision) ||
    revision <= 0 ||
    !isOneOf(STORED_ORIGINS, origin)
  ) {
    return null;
  }
  return {
    skillId: skillId.trim(),
    slug: slug.trim(),
    revision,
    origin,
  };
}

function parseOwnershipMetadata(text: string): InstalledSkillMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isDynamicRecord(parsed)) return null;
  if (
    parsed.managedBy !== "openbot" ||
    !isString(parsed.slug) ||
    !parsed.slug.trim() ||
    !isNumber(parsed.version) ||
    !Number.isInteger(parsed.version) ||
    parsed.version <= 0
  ) {
    return null;
  }
  const slug = parsed.slug.trim();
  return {
    skillId: `managed:${slug}`,
    slug,
    revision: parsed.version,
    origin: "managed",
  };
}

export const readSkillDirectoryMetadata = Effect.fn("SkillMetadata.readDirectory")(function* (
  directory: string,
): Effect.fn.Return<InstalledSkillMetadata | null> {
  const sidecar = yield* Effect.tryPromise({
    try: () => readFile(join(directory, SKILL_METADATA_FILE), "utf8"),
    catch: () => null,
  }).pipe(Effect.option);
  if (sidecar._tag === "Some") {
    const meta = parseSkillMetadata(sidecar.value);
    if (meta) return meta;
  }
  const ownership = yield* Effect.tryPromise({
    try: () => readFile(join(directory, SKILL_OWNERSHIP_MARKER), "utf8"),
    catch: () => null,
  }).pipe(Effect.option);
  if (ownership._tag === "Some") {
    const meta = parseOwnershipMetadata(ownership.value);
    if (meta) return meta;
  }
  return null;
});

export const readWorkspaceSkillLockEntries = Effect.fn("SkillMetadata.readWorkspaceLock")(function* (
  workspacePath: string,
): Effect.fn.Return<WorkspaceSkillLockEntry[]> {
  const raw = yield* Effect.tryPromise({
    try: () => readFile(join(workspacePath, ".openbot", "skills-lock.json"), "utf8"),
    catch: () => null,
  }).pipe(Effect.option);
  if (raw._tag === "None") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.value);
  } catch {
    return [];
  }
  if (!isDynamicRecord(parsed) || !isDynamicRecord(parsed.skills)) return [];
  const entries: WorkspaceSkillLockEntry[] = [];
  for (const candidate of Object.values(parsed.skills)) {
    if (!isDynamicRecord(candidate)) continue;
    if (
      !isString(candidate.skillId) ||
      !candidate.skillId.trim() ||
      !isString(candidate.slug) ||
      !candidate.slug.trim() ||
      !isString(candidate.name) ||
      !isNumber(candidate.version) ||
      !Number.isInteger(candidate.version) ||
      candidate.version <= 0
    ) {
      continue;
    }
    if (candidate.enabled !== undefined && !isBoolean(candidate.enabled)) continue;
    const folders = Array.isArray(candidate.folders)
      ? candidate.folders.filter((item): item is string => isString(item) && item.trim().length > 0)
      : [];
    const description =
      isString(candidate.description) && candidate.description.trim().length > 0
        ? candidate.description.trim()
        : undefined;
    entries.push({
      skillId: candidate.skillId.trim(),
      slug: candidate.slug.trim(),
      name: candidate.name.trim() || candidate.slug.trim(),
      version: candidate.version,
      enabled: candidate.enabled !== false,
      ...(description ? { description } : {}),
      folders,
    });
  }
  return entries;
});
