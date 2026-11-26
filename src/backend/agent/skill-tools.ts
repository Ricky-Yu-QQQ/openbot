import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import type {
  CreateLocalSkillInput,
  InstalledSkill,
  LocalSkillRevisionInput,
  MarketplaceSkillDetail,
  ReviseLocalSkillInput,
  SetEnabledSkillInput,
  SkillConversationEvent,
  UninstallSkillInput,
} from "@openbot/contracts/ipc";
import { GITHUB_SKILL_ID_MAX_LENGTH } from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { Effect } from "effect";
import { z } from "zod";
import { ToolOperationFailed, toolStep } from "./tool-operation";

const sourcePath = z.string().min(1).max(INPUT_LIMITS.path);
const skillId = z.string().regex(/^local-skill-[\da-f-]{36}$/u);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const createSkillSchema = z.object({ sourcePath }).strict();
export const reviseSkillSchema = z.object({ skillId, expectedRevision: revision, sourcePath }).strict();
const learnedFrom = z.enum(["repeat", "correction", "demonstration"]).optional();
const createSkillToolSchema = createSkillSchema.extend({ learnedFrom });
const reviseSkillToolSchema = reviseSkillSchema.extend({ learnedFrom });
export const readSkillSchema = z.object({ skillId, revision: revision.optional() }).strict();
const skillQuery = z.string().trim().min(1).max(200);
export const skillSearchSchema = z
  .object({
    query: skillQuery,
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();
export const skillReadSchema = z
  .object({
    skillId: z.string().trim().min(1).max(GITHUB_SKILL_ID_MAX_LENGTH).optional(),
    slug: z.string().trim().min(1).max(128).optional(),
    revision: revision.optional(),
  })
  .strict()
  .refine((input) => input.skillId !== undefined || input.slug !== undefined, {
    message: "Provide skillId or slug.",
  });
export const SKILL_DISCOVERY_TOOL_DEFINITIONS = [
  {
    name: "skill_search",
    description:
      "Search authorized workspace, managed, and visible user skills by name or task keywords before following a skill.",
    shape: skillSearchSchema.shape,
  },
  {
    name: "skill_read",
    description:
      "Load an authorized skill's full instructions and helper file list by skillId or slug (with optional exact revision).",
    shape: skillReadSchema.shape,
  },
];
const targetAgentId = z
  .string()
  .trim()
  .min(1)
  .max(INPUT_LIMITS.identifier)
  .describe("Stable id of the agent to change, from list_agents. Omit it to change your own agent.")
  .optional();
const installedSkillId = z.string().trim().min(1).max(GITHUB_SKILL_ID_MAX_LENGTH);
export const installLocalSkillSchema = z.object({ agentId: targetAgentId, skillId, revision }).strict();
const setSkillEnabledSchema = z
  .object({ agentId: targetAgentId, skillId: installedSkillId, enabled: z.boolean() })
  .strict();
const uninstallSkillSchema = z.object({ agentId: targetAgentId, skillId: installedSkillId }).strict();

export interface UnreadableLocalSkill {
  skillId: string;
  error: string;
}

export interface LocalSkillListing {
  skills: MarketplaceSkillDetail[];
  unreadable: UnreadableLocalSkill[];
}

export interface LocalSkillTools {
  create(input: CreateLocalSkillInput): Effect.Effect<MarketplaceSkillDetail, ToolOperationFailed>;
  revise(input: ReviseLocalSkillInput): Effect.Effect<MarketplaceSkillDetail, ToolOperationFailed>;
  list(): Effect.Effect<LocalSkillListing, ToolOperationFailed>;
  get(
    input: LocalSkillRevisionInput,
  ): Effect.Effect<MarketplaceSkillDetail & { archivePath: string }, ToolOperationFailed>;
  install(
    input: LocalSkillRevisionInput & { agentId: string; revision: number },
  ): Effect.Effect<InstalledSkill, ToolOperationFailed>;
  listInstalled(agentId: string): Effect.Effect<InstalledSkill[], ToolOperationFailed>;
  setEnabled(input: SetEnabledSkillInput): Effect.Effect<InstalledSkill, ToolOperationFailed>;
  uninstall(input: UninstallSkillInput): Effect.Effect<void, ToolOperationFailed>;
}

export const LOCAL_SKILL_TOOL_DEFINITIONS = [
  {
    name: "create_skill",
    description:
      "Save a reusable skill from a workspace folder after the user asks, or when your instructions allow Automatic Skill Learning. For an automatic save, set learnedFrom to the evidence type. Follow openbot-skill-creator. Saves to the shared local library and installs for you. Does not publish or execute scripts.",
    shape: createSkillToolSchema.shape,
  },
  {
    name: "revise_skill",
    description:
      "Save a local skill revision from a workspace folder after the user asks, or when your instructions allow Automatic Skill Learning. For an automatic save, set learnedFrom to the evidence type. Read first and supply expectedRevision. Use a separate draft folder. Installs for you only.",
    shape: reviseSkillToolSchema.shape,
  },
  {
    name: "list_local_skills",
    description: "List shared skills stored on this computer, including their current revisions.",
    shape: {},
  },
  {
    name: "read_local_skill",
    description: "Read a local skill's instructions, file list and revision before using or revising it.",
    shape: readSkillSchema.shape,
  },
  {
    name: "install_local_skill",
    description:
      "Install a selected local skill revision for yourself or another local agent when the user asks to add or update it. Omit agentId for yourself. Preserves disabled state and refuses to overwrite modified files.",
    shape: installLocalSkillSchema.shape,
  },
  {
    name: "set_skill_enabled",
    description:
      "Turn an installed skill on or off for yourself or another local agent. Omit agentId for yourself. Get the skillId from read_agent. Refuses to turn off a skill whose files were changed.",
    shape: setSkillEnabledSchema.shape,
  },
  {
    name: "uninstall_skill",
    description:
      "Remove an installed skill from yourself or another local agent when the user asks. Omit agentId for yourself. Get the skillId from read_agent. Refuses to remove a skill whose files were changed; only the user can remove those. Cannot remove a workspace folder skill. The local library keeps the skill.",
    shape: uninstallSkillSchema.shape,
  },
];

function skillToolSummary(skill: MarketplaceSkillDetail) {
  return {
    id: skill.id,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    version: skill.version,
    updatedAt: skill.updatedAt,
  };
}

function skillToolDetail(skill: MarketplaceSkillDetail) {
  return {
    ...skillToolSummary(skill),
    files: skill.files,
    instructions: skill.instructions,
    ...(skill.examplePrompt ? { examplePrompt: skill.examplePrompt } : {}),
  };
}

export const runLocalSkillTool = Effect.fn("SkillTools.run")(function* (
  api: LocalSkillTools,
  agentId: string,
  tool: string,
  args: unknown,
  targetAgent: (agentId: string | undefined) => string,
  onChanged?: (event: SkillConversationEvent) => void,
  mayLearn?: () => boolean,
) {
  switch (tool) {
    case "create_skill": {
      const { learnedFrom, ...input } = yield* toolStep(() => createSkillToolSchema.parse(args));
      if (learnedFrom && !mayLearn?.()) return yield* automaticLearningRefused();
      const skill = yield* api.create({ agentId, ...input });
      onChanged?.({ action: "created", skillId: skill.id, revision: skill.version, skillName: skill.name });
      return skillToolDetail(skill);
    }
    case "revise_skill": {
      const { learnedFrom, ...input } = yield* toolStep(() => reviseSkillToolSchema.parse(args));
      if (learnedFrom && !mayLearn?.()) return yield* automaticLearningRefused();
      const skill = yield* api.revise({ agentId, ...input });
      onChanged?.({ action: "revised", skillId: skill.id, revision: skill.version, skillName: skill.name });
      return skillToolDetail(skill);
    }
    case "read_local_skill": {
      const input = yield* toolStep(() => readSkillSchema.parse(args));
      const skill = yield* api.get({
        skillId: input.skillId,
        ...(input.revision === undefined ? {} : { revision: input.revision }),
      });
      return { ...skillToolDetail(skill), archivePath: skill.archivePath };
    }
    case "install_local_skill": {
      const input = yield* toolStep(() => installLocalSkillSchema.parse(args));
      const target = yield* toolStep(() => targetAgent(input.agentId));
      const skill = yield* api.install({ ...input, agentId: target });
      onChanged?.({
        action: "installed",
        skillId: skill.skillId,
        revision: skill.installedVersion,
        skillName: skill.name,
      });
      return skill;
    }
    case "list_local_skills": {
      const { skills, unreadable } = yield* api.list();
      const listed = skills.map(skillToolSummary);
      return unreadable.length ? { skills: listed, unreadable } : listed;
    }
    case "set_skill_enabled": {
      const input = yield* toolStep(() => setSkillEnabledSchema.parse(args));
      const target = yield* toolStep(() => targetAgent(input.agentId));
      return yield* api.setEnabled({ ...input, agentId: target });
    }
    case "uninstall_skill": {
      const input = yield* toolStep(() => uninstallSkillSchema.parse(args));
      const target = yield* toolStep(() => targetAgent(input.agentId));
      const installed = yield* api.listInstalled(target);
      if (!installed.some((skill) => skill.skillId === input.skillId && skill.origin !== "workspace")) {
        return yield* new ToolOperationFailed({ cause: new Error(sourceText("error.skill.notFound")) });
      }
      yield* api.uninstall({ agentId: target, skillId: input.skillId });
      return { agentId: target, skillId: input.skillId, removed: true };
    }
    default:
      return yield* new ToolOperationFailed({ cause: new Error("Unknown local skill tool.") });
  }
});

function automaticLearningRefused(): ToolOperationFailed {
  return new ToolOperationFailed({
    cause: new Error(
      "Automatic Skill Learning requires the current Automatic setting and a turn the user opened. Leave the skill unchanged and continue the task.",
    ),
  });
}
