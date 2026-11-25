import {
  type CreateScopedMemoryInput,
  type DeleteScopedMemoryInput,
  isScopedAgentMemory,
  isScopedMemoryState,
  type ScopedAgentMemory,
  type ScopedMemoryState,
  type UpdateScopedMemoryInput,
} from "@openbot/contracts/ipc";
import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import {
  SCOPED_AGENT_MEMORY_PAGE_SIZE,
  SCOPED_AGENT_MEMORY_ROUTES,
} from "@openbot/contracts/team-protocol/scoped-agent-memories-v1";
import { Effect } from "effect";
import type { AgentMemoriesRequest } from "./team-api-requests";

function decodeScopedMemoryFromHost(value: unknown): ScopedAgentMemory {
  if (!isScopedAgentMemory(value) || !value.writable) throw new Error("The host returned an invalid saved memory.");
  return value;
}

function decodePage(value: unknown, after: string | null): ScopedMemoryState & { nextCursor: string | null } {
  if (
    !isDynamicRecord(value) ||
    !(value.nextCursor === null || isString(value.nextCursor)) ||
    !isScopedMemoryState(value)
  )
    throw new Error("The host returned an invalid scoped memory page.");
  const { projects, memories, nextCursor } = value;
  if (
    memories.length > SCOPED_AGENT_MEMORY_PAGE_SIZE ||
    memories.some((memory, index) => {
      const previous = index === 0 ? after : memories[index - 1]?.id;
      return previous !== null && previous !== undefined && memory.id <= previous;
    }) ||
    (nextCursor !== null && nextCursor !== memories.at(-1)?.id)
  )
    throw new Error("The host returned an invalid scoped memory cursor.");
  return { projects, memories, nextCursor };
}

export const readScopedMemories = Effect.fn("TeamClient.readScopedMemories")(function* <E>(
  request: AgentMemoriesRequest<E>,
  agentId: string,
): Effect.fn.Return<ScopedMemoryState, E> {
  let after: string | null = null;
  let projects: ScopedMemoryState["projects"] = [];
  const memories: ScopedAgentMemory[] = [];
  do {
    const cursor = after;
    const page: ScopedMemoryState & { nextCursor: string | null } = yield* request(
      "POST",
      SCOPED_AGENT_MEMORY_ROUTES.page,
      (value) => decodePage(value, cursor),
      {
        agentId,
        after,
      },
    );
    projects = page.projects;
    memories.push(...page.memories);
    after = page.nextCursor;
  } while (after !== null);
  const projectIds = new Set(projects.map((project) => project.id));
  return {
    projects,
    memories: memories
      .filter((memory) => memory.scope === "user" || projectIds.has(memory.projectId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
  };
});

export function createScopedMemory<E>(request: AgentMemoriesRequest<E>, input: CreateScopedMemoryInput) {
  const body = { agentId: input.agentId, text: input.text, scope: input.scope };
  return request(
    "POST",
    SCOPED_AGENT_MEMORY_ROUTES.create,
    (value) => {
      const memory = decodeScopedMemoryFromHost(value);
      if (memory.scope !== input.scope || memory.projectId !== input.projectId)
        throw new Error("The host saved the memory in a different scope.");
      return memory;
    },
    input.scope === "project" ? { ...body, projectId: input.projectId } : body,
  );
}

export function updateScopedMemory<E>(request: AgentMemoriesRequest<E>, input: UpdateScopedMemoryInput) {
  return request(
    "POST",
    SCOPED_AGENT_MEMORY_ROUTES.update,
    (value) => {
      const memory = decodeScopedMemoryFromHost(value);
      if (memory.id !== input.memoryId) throw new Error("The host updated a different memory.");
      return memory;
    },
    { ...input },
  );
}

export function deleteScopedMemory<E>(request: AgentMemoriesRequest<E>, input: DeleteScopedMemoryInput) {
  return request("POST", SCOPED_AGENT_MEMORY_ROUTES.delete, () => undefined, { ...input });
}
