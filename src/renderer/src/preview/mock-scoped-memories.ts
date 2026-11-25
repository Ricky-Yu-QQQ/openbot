import type {
  AgentEvent,
  ClientAgentSummary,
  DeleteScopedMemoryInput,
  OpenBotDesktopApi,
  ScopedAgentMemory,
  ScopedMemoryState,
} from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";

type ScopedMemoryMethods = Pick<
  OpenBotDesktopApi["agent"],
  "listScopedMemories" | "createScopedMemory" | "updateScopedMemory" | "deleteScopedMemory"
>;

export function mockScopedMemories(
  agents: () => readonly ClientAgentSummary[],
  emit: (event: AgentEvent) => void,
): ScopedMemoryMethods {
  const entries = new Map<string, { agentId: string; memory: ScopedAgentMemory }>();
  const projectIds = new Map<string, string>();
  function projects(agentId: string): ScopedMemoryState["projects"] {
    const folders = agents().find((agent) => agent.id === agentId)?.additionalFolders ?? [];
    return [...new Set(folders)].map((folder) => {
      const id = projectIds.get(folder) ?? `project-${projectIds.size + 1}`;
      projectIds.set(folder, id);
      return {
        id,
        name:
          folder
            .split(/[/\\]+/)
            .filter(Boolean)
            .at(-1) ?? folder,
      };
    });
  }

  function changed(memory: ScopedAgentMemory): void {
    for (const agent of agents()) {
      if (memory.scope === "user" || projects(agent.id).some((project) => project.id === memory.projectId)) {
        emit({ type: "memories-changed", agentId: agent.id });
      }
    }
  }

  function requireWritable(input: DeleteScopedMemoryInput): ScopedAgentMemory {
    const entry = entries.get(input.memoryId);
    if (!entry) throw new Error(sourceText("error.backend.memoryGone"));
    if (entry.agentId !== input.agentId) throw new Error(sourceText("error.backend.scopedMemoryOwner"));
    if (entry.memory.revision !== input.expectedRevision)
      throw new Error(sourceText("error.backend.scopedMemoryConflict"));
    if (entry.memory.scope === "project" && !projects(input.agentId).some(({ id }) => id === entry.memory.projectId))
      throw new Error(sourceText("error.backend.scopedMemoryProject"));
    return entry.memory;
  }

  return {
    listScopedMemories: async (agentId) => {
      const linked = projects(agentId);
      const memories = [...entries.values()]
        .filter(({ memory }) => memory.scope === "user" || linked.some(({ id }) => id === memory.projectId))
        .map((entry) => ({ ...entry.memory, writable: entry.agentId === agentId }));
      return { projects: linked, memories };
    },
    createScopedMemory: async (input) => {
      const target =
        input.scope === "user" ? { scope: input.scope } : { scope: input.scope, projectId: input.projectId };
      if (target.scope === "project" && !projects(input.agentId).some(({ id }) => id === target.projectId))
        throw new Error(sourceText("error.backend.scopedMemoryProject"));
      const memory: ScopedAgentMemory = {
        ...target,
        id: crypto.randomUUID(),
        text: input.text.trim(),
        updatedAt: new Date().toISOString(),
        revision: 1,
        writable: true,
      };
      entries.set(memory.id, { agentId: input.agentId, memory });
      changed(memory);
      return { ...memory };
    },
    updateScopedMemory: async (input) => {
      const previous = requireWritable(input);
      const memory = {
        ...previous,
        text: input.text.trim(),
        updatedAt: new Date().toISOString(),
        revision: previous.revision + 1,
      };
      entries.set(memory.id, { agentId: input.agentId, memory });
      changed(memory);
      return { ...memory };
    },
    deleteScopedMemory: async (input) => {
      const memory = requireWritable(input);
      entries.delete(memory.id);
      changed(memory);
    },
  };
}
