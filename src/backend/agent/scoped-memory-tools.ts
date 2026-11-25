import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import {
  type AgentSummary,
  agentMemoryEnabled,
  type ConversationMemoryChange,
  type CreateScopedMemoryInput,
  type DeleteScopedMemoryInput,
  type ScopedAgentMemory,
  type ScopedMemoryTarget,
  type UpdateScopedMemoryInput,
} from "@openbot/contracts/ipc";
import { isNumber, isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { memoryFactKey } from "../memory-store";
import { type DynamicToolCallParams, isRecord } from "../protocol";
import { type OpenBotToolResponse, openBotToolFailure, openBotToolResult } from "./routine-tools";
import { type ScopedMemoryStore, scopedMemoryProjects } from "./scoped-memory-store";

type Pending =
  | { type: "create"; input: CreateScopedMemoryInput }
  | { type: "update"; input: UpdateScopedMemoryInput }
  | { type: "delete"; input: DeleteScopedMemoryInput };

interface ScopedMutation {
  agentId: string;
  memory: ScopedAgentMemory | null;
  change: ConversationMemoryChange;
}

export class ScopedMemoryTools {
  readonly #pending = new Map<string, Map<string, Pending>>();
  readonly #store: ScopedMemoryStore;

  constructor(store: ScopedMemoryStore) {
    this.#store = store;
  }

  clear(): void {
    this.#pending.clear();
  }

  stage(
    params: DynamicToolCallParams,
    agent: AgentSummary,
    writable: boolean,
    redact: (value: string) => string,
  ): OpenBotToolResponse | null {
    if (params.tool !== "remember" && params.tool !== "forget_memory") return null;
    const args = params.arguments;
    if (!isRecord(args)) return null;
    if (args.scope === undefined || args.scope === "agent")
      return args.projectId === undefined ? null : openBotToolFailure("A projectId requires project scope.");
    const target = scopedTarget(args.scope, args.projectId);
    if (!target) return openBotToolFailure("Use scope user or scope project with a linked projectId.");
    if (!writable)
      return openBotToolFailure(
        "Shared memories can change only in a direct request from someone who can manage this agent.",
      );
    if (target.scope === "project" && !scopedMemoryProjects(agent).some(({ id }) => id === target.projectId))
      return openBotToolFailure(sourceText("error.backend.scopedMemoryProject"));
    if (args.site !== undefined || args.inclusion !== undefined)
      return openBotToolFailure("Site and inclusion apply to private memories.");
    const text = isString(args.text) ? redact(args.text).trim() : "";
    if (params.tool === "remember" && (!text || text.length > INPUT_LIMITS.agentMemoryText))
      return openBotToolFailure(
        sourceText(text ? "error.backend.memoryTextTooLong" : "error.backend.memoryTextRequired"),
      );
    let pending: Pending;
    if (args.memoryId === undefined && params.tool === "remember") {
      pending = { type: "create", input: { ...target, agentId: agent.id, text } };
    } else {
      if (!isString(args.memoryId) || !args.memoryId || args.memoryId.length > INPUT_LIMITS.identifier)
        return openBotToolFailure("Use the memoryId from list_memories or search_memories.");
      const current = this.#store.get(agent, args.memoryId);
      if (!current || current.scope !== target.scope || current.projectId !== target.projectId)
        return openBotToolFailure(sourceText("error.backend.memoryGone"));
      if (!current.writable) return openBotToolFailure(sourceText("error.backend.scopedMemoryOwner"));
      if (!isNumber(args.expectedRevision) || current.revision !== args.expectedRevision)
        return openBotToolFailure(sourceText("error.backend.scopedMemoryConflict"));
      const input = { agentId: agent.id, memoryId: current.id, expectedRevision: current.revision };
      pending = params.tool === "remember" ? { type: "update", input: { ...input, text } } : { type: "delete", input };
    }
    const turn = this.#pending.get(params.turnId) ?? new Map<string, Pending>();
    if (!turn.has(params.callId)) turn.set(params.callId, pending);
    this.#pending.set(params.turnId, turn);
    return openBotToolResult({ status: "staged", ...target, memoryId: args.memoryId ?? null });
  }

  finish(
    turnId: string,
    completed: boolean,
    agentFor: (id: string) => AgentSummary | undefined,
    emitError: (code: string, error: unknown, agentId: string) => void,
  ): ScopedMutation[] {
    const turn = this.#pending.get(turnId);
    this.#pending.delete(turnId);
    if (!turn || !completed) return [];
    const mutations: ScopedMutation[] = [];
    for (const [callId, pending] of turn) {
      const agent = agentFor(pending.input.agentId);
      if (!agent || !agentMemoryEnabled(agent)) continue;
      try {
        const saved = this.#commit(agent, pending);
        if (saved) mutations.push({ agentId: agent.id, ...saved });
      } catch (error) {
        emitError("memory_commit_failed", error, agent.id);
        const memory = pending.type === "create" ? null : this.#store.get(agent, pending.input.memoryId);
        const text = pending.type === "delete" ? memory?.text : pending.input.text;
        if (text)
          mutations.push({
            agentId: agent.id,
            memory: null,
            change: {
              memoryId: memory?.id ?? `unsaved-${callId}`.slice(0, INPUT_LIMITS.identifier),
              action: "notChanged",
              text,
            },
          });
      }
    }
    return mutations;
  }

  #commit(agent: AgentSummary, pending: Pending): Omit<ScopedMutation, "agentId"> | null {
    if (pending.type === "delete") {
      const memory = this.#store.delete(agent, pending.input);
      return { memory, change: { memoryId: memory.id, text: memory.text, action: "forgotten" } };
    }
    if (pending.type === "update") {
      const previous = this.#store.get(agent, pending.input.memoryId);
      const memory = this.#store.update(agent, pending.input);
      return previous && previous.revision !== memory.revision
        ? { memory, change: { memoryId: memory.id, text: memory.text, previousText: previous.text, action: "updated" } }
        : null;
    }
    const key = memoryFactKey(pending.input.text);
    const exists = this.#store
      .list(agent)
      .memories.some(
        (memory) =>
          memory.writable &&
          memory.scope === pending.input.scope &&
          memory.projectId === pending.input.projectId &&
          memoryFactKey(memory.text) === key,
      );
    const memory = this.#store.create(agent, pending.input);
    return exists ? null : { memory, change: { memoryId: memory.id, text: memory.text, action: "saved" } };
  }
}

function scopedTarget(scope: unknown, projectId: unknown): ScopedMemoryTarget | null {
  if (scope === "user" && projectId === undefined) return { scope };
  if (scope === "project" && isString(projectId) && /^[0-9a-f]{64}$/u.test(projectId)) return { scope, projectId };
  return null;
}
