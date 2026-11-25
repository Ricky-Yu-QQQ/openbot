import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import type { CreateScopedMemoryInput, DeleteScopedMemoryInput, UpdateScopedMemoryInput } from "@openbot/contracts/ipc";
import { isNumber } from "@openbot/contracts/runtime-values";
import { isObject, requireString } from "./validation";

export function parseCreateScopedMemory(value: unknown): CreateScopedMemoryInput {
  if (!isObject(value)) throw new Error("Invalid scoped memory creation request.");
  const agentId = requireString(value.agentId, "agentId");
  const text = requireString(value.text, "text", INPUT_LIMITS.agentMemoryText);
  if (value.scope === "project") {
    return { agentId, text, scope: "project", projectId: requireString(value.projectId, "projectId") };
  }
  if (value.scope === "user" && value.projectId === undefined) return { agentId, text, scope: "user" };
  throw new Error("Invalid memory scope.");
}

export function parseDeleteScopedMemory(value: unknown): DeleteScopedMemoryInput {
  if (!isObject(value)) throw new Error("Invalid scoped memory deletion request.");
  const revision = value.expectedRevision;
  if (!isNumber(revision) || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("expectedRevision must be a non-negative integer.");
  }
  return {
    agentId: requireString(value.agentId, "agentId"),
    memoryId: requireString(value.memoryId, "memoryId"),
    expectedRevision: revision,
  };
}

export function parseUpdateScopedMemory(value: unknown): UpdateScopedMemoryInput {
  if (!isObject(value)) throw new Error("Invalid scoped memory update request.");
  return {
    ...parseDeleteScopedMemory(value),
    text: requireString(value.text, "text", INPUT_LIMITS.agentMemoryText),
  };
}
