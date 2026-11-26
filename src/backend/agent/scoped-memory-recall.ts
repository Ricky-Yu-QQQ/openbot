import type { ContextMemory } from "@openbot/contracts/agent-memory-context";
import type { ScopedAgentMemory, ScopedMemoryState } from "@openbot/contracts/ipc";
import { memoryFactKey } from "../memory-store";
import { compareLexicalScores, scoreLexicalText, tokenizeLexicalQuery } from "./lexical-search";

const PROMPT_PROJECT_LIMIT = 3;
const PROMPT_PROJECT_FACTS = 25;
const PROMPT_USER_FACTS = 50;

export function scopedPromptMemories(
  state: ScopedMemoryState,
  privateMemories: readonly ContextMemory[],
): ContextMemory[] {
  const projectNames = new Map(state.projects.map((project) => [project.id, project.name]));
  const projectIds = new Set(
    [...new Set(state.memories.flatMap((memory) => (memory.scope === "project" ? [memory.projectId] : [])))].slice(
      0,
      PROMPT_PROJECT_LIMIT,
    ),
  );
  const seen = new Set(privateMemories.map(({ text }) => memoryFactKey(text)));
  const next: ContextMemory[] = [];
  for (const projectId of projectIds) {
    const entries = state.memories.filter((memory) => memory.projectId === projectId).slice(0, PROMPT_PROJECT_FACTS);
    for (const memory of entries) add(memory, projectNames.get(projectId));
  }
  for (const memory of state.memories.filter(({ scope }) => scope === "user").slice(0, PROMPT_USER_FACTS)) add(memory);
  return next;

  function add(memory: ScopedAgentMemory, projectName?: string): void {
    const key = memoryFactKey(memory.text);
    if (seen.has(key)) return;
    seen.add(key);
    next.push({
      id: memory.id,
      text: memory.text,
      origin: "manual",
      scope: memory.scope,
      ...(projectName ? { projectName } : {}),
    });
  }
}

export function searchScopedMemories(memories: readonly ScopedAgentMemory[], query: string): ScopedAgentMemory[] {
  const tokens = tokenizeLexicalQuery(query);
  return memories
    .flatMap((memory) => {
      const score = scoreLexicalText(memory.text, tokens);
      return score.matched ? [{ memory, score }] : [];
    })
    .sort(
      (first, second) =>
        compareLexicalScores(first.score, second.score) ||
        Number(second.memory.scope === "project") - Number(first.memory.scope === "project"),
    )
    .map(({ memory }) => memory);
}
