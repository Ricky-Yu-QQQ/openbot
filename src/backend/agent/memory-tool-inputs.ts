import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import { z } from "zod";

const memoryId = z.string().min(1).max(INPUT_LIMITS.identifier);

const memoryScope = z.enum(["agent", "user", "project"]).optional();
const projectId = z.string().min(1).max(INPUT_LIMITS.identifier).optional();

export const memoryScopeShape = {
  scope: memoryScope,
  projectId,
};

export const scopedMemoryRevision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional();

const searchMemoriesInput = z.strictObject({
  query: z.string().trim().min(1).max(256),
  limit: z.number().int().min(1).max(10).optional(),
  ...memoryScopeShape,
});

export const searchMemoriesArguments = searchMemoriesInput.extend({
  limit: z
    .number()
    .int()
    .optional()
    .transform((limit) => (limit === undefined ? undefined : Math.min(Math.max(limit, 1), 10))),
});

export const listMemoriesInput = z.strictObject({
  after: memoryId.nullable().optional(),
  ...memoryScopeShape,
});

export const setMemoryInclusionInput = z.strictObject({
  changes: z
    .array(
      z.strictObject({
        memoryId,
        inclusion: z.enum(["essential", "searchable"]),
        expectedRevision: z.number().int().min(0),
      }),
    )
    .min(1)
    .max(25),
});

export const MEMORY_RECALL_TOOL_DEFINITIONS = [
  {
    name: "search_memories",
    description:
      "Search private, linked-project and shared user memories available in this chat. Set scope to search only that scope. Search terms are words. Shared entries have their own revision and are editable only by the writer.",
    shape: searchMemoriesInput.shape,
  },
  {
    name: "list_memories",
    description:
      "List private memories by default and show which projects can share memories. Set scope user or project to list those memories. Pass nextCursor as after for the next page. Search is usually better for a specific fact.",
    shape: listMemoriesInput.shape,
  },
  {
    name: "set_memory_inclusion",
    description:
      "Stage selection of memories to include in every prompt. Use essential only for facts needed across tasks, and searchable for other facts. Read current revisions with search_memories or list_memories. Changes commit together only after a successful turn, within the prompt budget. User-controlled choices cannot be changed. This never deletes memory text.",
    shape: setMemoryInclusionInput.shape,
  },
];
