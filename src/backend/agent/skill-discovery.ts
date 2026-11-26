import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { MANAGED_SKILL_FOLDERS } from "@openbot/contracts/agent-providers";
import type { AgentSummary } from "@openbot/contracts/ipc";
import { redactSecrets, redactText } from "@openbot/logging";
import { Effect } from "effect";
import {
  homeSkillRoot,
  homeSkillTagId,
  listHomeSkills,
  SKILL_METADATA_FILE,
  SKILL_OWNERSHIP_MARKER,
} from "../home-skills";
import { isPathInside } from "../path-containment";
import { readSkillFrontmatter } from "../skill-frontmatter";
import { compareLexicalScores, normalizeLexicalText, scoreLexicalText, tokenizeLexicalQuery } from "./lexical-search";
import { type InstalledSkillOrigin, readSkillDirectoryMetadata, readWorkspaceSkillLockEntries } from "./skill-metadata";
import { ToolOperationFailed } from "./tool-operation";

const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_HELPER_FILES = 100;
const SKILL_FOLDERS_ORDER = MANAGED_SKILL_FOLDERS;

export interface AuthorizedSkillSummary {
  readonly skillId: string;
  readonly slug: string;
  readonly name: string;
  readonly revision: number;
  readonly origin: Exclude<InstalledSkillOrigin, "unknown">;
  readonly description: string;
  readonly directory: string;
  readonly file: string;
}

export interface SkillSearchMatch {
  readonly skillId: string;
  readonly slug: string;
  readonly name: string;
  readonly revision: number;
  readonly origin: Exclude<InstalledSkillOrigin, "unknown">;
  readonly description: string;
  readonly reason: "exact-name" | "name-prefix" | "name-match" | "description-match";
}

export interface AuthorizedSkillDetail {
  readonly skillId: string;
  readonly slug: string;
  readonly name: string;
  readonly revision: number;
  readonly origin: Exclude<InstalledSkillOrigin, "unknown">;
  readonly path: string;
  readonly description: string;
  readonly instructions: string;
  readonly files: readonly string[];
}

const IGNORED_ENTRIES = new Set([".git", "node_modules", ".DS_Store", SKILL_METADATA_FILE, SKILL_OWNERSHIP_MARKER]);

const safeRealpath = (path: string) =>
  Effect.tryPromise({
    try: () => realpath(path),
    catch: () => null,
  }).pipe(Effect.option);

const safeReadFile = (path: string) =>
  Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: () => null,
  }).pipe(Effect.option);

const safeStat = (path: string) =>
  Effect.tryPromise({
    try: () => stat(path),
    catch: () => null,
  }).pipe(Effect.option);

const safeLstat = (path: string) =>
  Effect.tryPromise({
    try: () => lstat(path),
    catch: () => null,
  }).pipe(Effect.option);

const safeReaddir = (path: string) =>
  Effect.tryPromise({
    try: () => readdir(path, { withFileTypes: true }),
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed<Dirent[]>([])));

export const listAuthorizedSkills = Effect.fn("SkillDiscovery.listAuthorized")(function* (
  agent: Pick<AgentSummary, "workspacePath" | "excludedFolders">,
): Effect.fn.Return<AuthorizedSkillSummary[]> {
  const realWorkspaceOption = yield* safeRealpath(agent.workspacePath);
  const realWorkspace = realWorkspaceOption._tag === "Some" ? realWorkspaceOption.value : null;
  const seenSlugs = new Set<string>();
  const skills: AuthorizedSkillSummary[] = [];

  if (realWorkspace) {
    const lockEntries = yield* readWorkspaceSkillLockEntries(realWorkspace);
    for (const entry of lockEntries) {
      if (!entry.enabled) continue;
      const origin: Exclude<InstalledSkillOrigin, "unknown"> = entry.skillId.startsWith("local-skill-")
        ? "local"
        : "marketplace";
      const folders = [entry.slug, ...entry.folders];
      for (const slug of folders) {
        if (seenSlugs.has(slug)) continue;
        const resolved = yield* findContainedWorkspaceSkill(realWorkspace, slug);
        if (!resolved) continue;
        const frontmatter = readSkillFrontmatter(resolved.content, slug);
        const description =
          entry.description ?? (frontmatter.description ? frontmatter.description.trim() : undefined) ?? slug;
        seenSlugs.add(slug);
        skills.push({
          skillId: entry.skillId,
          slug,
          name: slug === entry.slug ? entry.name : slug,
          revision: entry.version,
          origin,
          description,
          directory: resolved.directory,
          file: resolved.file,
        });
      }
    }

    for (const folder of SKILL_FOLDERS_ORDER) {
      const parent = join(realWorkspace, folder);
      for (const dirent of yield* safeReaddir(parent)) {
        if (dirent.name.startsWith(".") || dirent.name.includes(".openbot-") || seenSlugs.has(dirent.name)) {
          continue;
        }
        const resolved = yield* resolveContainedSkillDirectory(realWorkspace, join(parent, dirent.name), dirent.name);
        if (!resolved) continue;
        const meta = yield* readSkillDirectoryMetadata(resolved.directory);
        if (meta?.origin === "managed") {
          const frontmatter = readSkillFrontmatter(resolved.content, dirent.name);
          if (frontmatter.problem !== undefined) continue;
          seenSlugs.add(dirent.name);
          skills.push({
            skillId: meta.skillId,
            slug: dirent.name,
            name: dirent.name,
            revision: meta.revision,
            origin: "managed",
            description: frontmatter.description,
            directory: resolved.directory,
            file: resolved.file,
          });
          continue;
        }
        const frontmatter = readSkillFrontmatter(resolved.content, dirent.name);
        if (frontmatter.problem !== undefined) continue;
        seenSlugs.add(dirent.name);
        skills.push({
          skillId: `workspace:${dirent.name}`,
          slug: dirent.name,
          name: dirent.name,
          revision: 1,
          origin: "workspace",
          description: frontmatter.description,
          directory: resolved.directory,
          file: resolved.file,
        });
      }
    }
  }

  const excluded = agent.excludedFolders ?? [];
  const homeRootOption = yield* safeRealpath(homeSkillRoot());
  const homeRoot = homeRootOption._tag === "Some" ? homeRootOption.value : null;
  if (homeRoot) {
    for (const homeSkill of yield* listHomeSkills()) {
      if (seenSlugs.has(homeSkill.slug)) continue;
      if (excluded.some((blocked) => isPathInside(blocked, homeSkill.directory))) continue;
      const realDir = yield* safeRealpath(homeSkill.directory);
      if (realDir._tag === "None" || !isPathInside(homeRoot, realDir.value)) continue;
      if (excluded.some((blocked) => isPathInside(blocked, realDir.value))) continue;
      seenSlugs.add(homeSkill.slug);
      skills.push({
        skillId: homeSkillTagId(homeSkill.slug),
        slug: homeSkill.slug,
        name: homeSkill.slug,
        revision: 1,
        origin: "home",
        description: homeSkill.description,
        directory: realDir.value,
        file: join(realDir.value, "SKILL.md"),
      });
    }
  }

  return skills;
});

const findContainedWorkspaceSkill = Effect.fn("SkillDiscovery.findWorkspaceSkill")(function* (
  realWorkspace: string,
  slug: string,
) {
  for (const folder of SKILL_FOLDERS_ORDER) {
    const candidate = yield* resolveContainedSkillDirectory(realWorkspace, join(realWorkspace, folder, slug), slug);
    if (candidate) return candidate;
  }
  return null;
});

const resolveContainedSkillDirectory = Effect.fn("SkillDiscovery.resolveContained")(function* (
  realRoot: string,
  directory: string,
  _slug: string,
) {
  const linkInfo = yield* safeLstat(directory);
  if (linkInfo._tag === "None" || linkInfo.value.isSymbolicLink() || !linkInfo.value.isDirectory()) return null;
  const realDirOption = yield* safeRealpath(directory);
  if (realDirOption._tag === "None" || !isPathInside(realRoot, realDirOption.value)) return null;
  const file = join(realDirOption.value, "SKILL.md");
  const fileLstat = yield* safeLstat(file);
  if (fileLstat._tag === "None" || fileLstat.value.isSymbolicLink()) return null;
  const fileReal = yield* safeRealpath(file);
  if (fileReal._tag === "None" || !isPathInside(realDirOption.value, fileReal.value)) return null;
  const fileStats = yield* safeStat(fileReal.value);
  if (fileStats._tag === "None" || !fileStats.value.isFile() || fileStats.value.size > MAX_SKILL_FILE_BYTES) {
    return null;
  }
  const contentOption = yield* safeReadFile(fileReal.value);
  if (contentOption._tag === "None") return null;
  return { directory: realDirOption.value, file: fileReal.value, content: contentOption.value };
});

export const searchAuthorizedSkills = Effect.fn("SkillDiscovery.searchAuthorized")(function* (
  agent: Pick<AgentSummary, "workspacePath" | "excludedFolders">,
  query: string,
  limit = 8,
): Effect.fn.Return<{ readonly skills: SkillSearchMatch[]; readonly total: number }> {
  const available = yield* listAuthorizedSkills(agent);
  const normalizedQuery = normalizeLexicalText(query);
  const tokens = tokenizeLexicalQuery(query);
  if (!normalizedQuery || tokens.matchTokens.length === 0) {
    return { skills: [], total: 0 };
  }

  const ranked: Array<{
    skill: AuthorizedSkillSummary;
    exact: number;
    prefix: number;
    reason: SkillSearchMatch["reason"];
    score: ReturnType<typeof scoreLexicalText>;
  }> = [];

  for (const skill of available) {
    const normalizedSlug = normalizeLexicalText(skill.slug);
    const normalizedName = normalizeLexicalText(skill.name);
    const exact = normalizedSlug === normalizedQuery || normalizedName === normalizedQuery ? 1 : 0;
    const prefix =
      !exact && (normalizedSlug.startsWith(normalizedQuery) || normalizedName.startsWith(normalizedQuery)) ? 1 : 0;
    const titleScore = scoreLexicalText(`${skill.slug} ${skill.name}`, tokens);
    const bodyScore = scoreLexicalText(`${skill.slug} ${skill.name} ${skill.description}`, tokens);
    if (!exact && !prefix && !bodyScore.matched) continue;
    const reason: SkillSearchMatch["reason"] = exact
      ? "exact-name"
      : prefix
        ? "name-prefix"
        : titleScore.matched
          ? "name-match"
          : "description-match";
    ranked.push({ skill, exact, prefix, reason, score: bodyScore });
  }

  ranked.sort(
    (left, right) =>
      right.exact - left.exact ||
      right.prefix - left.prefix ||
      compareLexicalScores(left.score, right.score) ||
      Number(left.skill.origin === "home") - Number(right.skill.origin === "home") ||
      left.skill.slug.localeCompare(right.skill.slug),
  );

  return {
    total: ranked.length,
    skills: ranked.slice(0, Math.max(1, limit)).map(({ skill, reason }) => ({
      skillId: skill.skillId,
      slug: skill.slug,
      name: skill.name,
      revision: skill.revision,
      origin: skill.origin,
      description: redactText(redactSecrets(skill.description)),
      reason,
    })),
  };
});

export const readAuthorizedSkill = Effect.fn("SkillDiscovery.readAuthorized")(function* (
  agent: Pick<AgentSummary, "workspacePath" | "excludedFolders">,
  input: { readonly skillId?: string; readonly slug?: string; readonly revision?: number },
): Effect.fn.Return<AuthorizedSkillDetail, ToolOperationFailed> {
  const available = yield* listAuthorizedSkills(agent);
  const found = available.find((skill) => {
    if (input.skillId !== undefined && input.slug !== undefined) {
      return skill.skillId === input.skillId && skill.slug === input.slug;
    }
    if (input.skillId !== undefined) return skill.skillId === input.skillId;
    if (input.slug !== undefined) return skill.slug === input.slug;
    return false;
  });
  if (!found) {
    return yield* new ToolOperationFailed({
      cause: new Error("Skill not found or not authorized for this agent."),
    });
  }
  if (input.revision !== undefined && found.revision !== input.revision) {
    return yield* new ToolOperationFailed({
      cause: new Error(`Skill ${found.slug} is at revision ${found.revision}, not revision ${input.revision}.`),
    });
  }
  const fileStats = yield* safeStat(found.file);
  if (fileStats._tag === "None" || !fileStats.value.isFile() || fileStats.value.size > MAX_SKILL_FILE_BYTES) {
    return yield* new ToolOperationFailed({
      cause: new Error(`Skill ${found.slug} instructions could not be read.`),
    });
  }
  const content = yield* safeReadFile(found.file);
  if (content._tag === "None") {
    return yield* new ToolOperationFailed({
      cause: new Error(`Skill ${found.slug} instructions could not be read.`),
    });
  }
  const files = yield* collectSkillFiles(found.directory);
  return {
    skillId: found.skillId,
    slug: found.slug,
    name: found.name,
    revision: found.revision,
    origin: found.origin,
    path: found.file,
    description: redactText(redactSecrets(found.description)),
    instructions: redactText(redactSecrets(content.value)),
    files,
  };
});

const collectSkillFiles = Effect.fn("SkillDiscovery.collectFiles")(function* (root: string) {
  const files: string[] = [];
  const visit = (directory: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const entry of yield* safeReaddir(directory)) {
        if (files.length >= MAX_HELPER_FILES) return;
        if (IGNORED_ENTRIES.has(entry.name)) continue;
        const target = join(directory, entry.name);
        const linkInfo = yield* safeLstat(target);
        if (linkInfo._tag === "None" || linkInfo.value.isSymbolicLink()) continue;
        if (linkInfo.value.isDirectory()) {
          yield* visit(target);
        } else if (linkInfo.value.isFile()) {
          files.push(relative(root, target).replaceAll("\\", "/"));
        }
      }
    });
  yield* visit(root);
  return files.sort();
});
