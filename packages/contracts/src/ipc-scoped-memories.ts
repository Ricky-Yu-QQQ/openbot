import { INPUT_LIMITS } from "./input-limits";
import { isBoolean, isDynamicRecord, isNumber, isString } from "./runtime-values";

export type ScopedMemoryTarget = { scope: "user"; projectId?: never } | { scope: "project"; projectId: string };

export interface ScopedMemoryProject {
  id: string;
  name: string;
}

export type ScopedAgentMemory = ScopedMemoryTarget & {
  id: string;
  text: string;
  revision: number;
  updatedAt: string;
  writable: boolean;
};

export interface ScopedMemoryState {
  projects: ScopedMemoryProject[];
  memories: ScopedAgentMemory[];
}

export type CreateScopedMemoryInput = ScopedMemoryTarget & { agentId: string; text: string };

export interface DeleteScopedMemoryInput {
  agentId: string;
  memoryId: string;
  expectedRevision: number;
}

export interface UpdateScopedMemoryInput extends DeleteScopedMemoryInput {
  text: string;
}

function boundedText(value: unknown, maximum: number): value is string {
  return isString(value) && value.trim().length > 0 && value.length <= maximum;
}

function isScopedMemoryProject(value: unknown): value is ScopedMemoryProject {
  return (
    isDynamicRecord(value) &&
    boundedText(value.id, INPUT_LIMITS.identifier) &&
    isString(value.name) &&
    value.name.length > 0 &&
    value.name.length <= INPUT_LIMITS.path
  );
}

export function isScopedAgentMemory(value: unknown): value is ScopedAgentMemory {
  return (
    isDynamicRecord(value) &&
    ((value.scope === "user" && value.projectId === undefined) ||
      (value.scope === "project" && boundedText(value.projectId, INPUT_LIMITS.identifier))) &&
    boundedText(value.id, INPUT_LIMITS.identifier) &&
    boundedText(value.text, INPUT_LIMITS.agentMemoryText) &&
    isNumber(value.revision) &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    boundedText(value.updatedAt, 64) &&
    isBoolean(value.writable)
  );
}

export function isScopedMemoryState(value: unknown): value is ScopedMemoryState {
  if (
    !isDynamicRecord(value) ||
    !Array.isArray(value.projects) ||
    !value.projects.every(isScopedMemoryProject) ||
    !Array.isArray(value.memories) ||
    !value.memories.every(isScopedAgentMemory)
  )
    return false;
  const projectIds = new Set(value.projects.map((project) => project.id));
  return (
    projectIds.size === value.projects.length &&
    new Set(value.memories.map((memory) => memory.id)).size === value.memories.length &&
    value.memories.every((memory) => memory.scope === "user" || projectIds.has(memory.projectId))
  );
}
