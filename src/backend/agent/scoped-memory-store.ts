import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, normalize, parse, sep } from "node:path";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import type {
  AgentSummary,
  CreateScopedMemoryInput,
  DeleteScopedMemoryInput,
  ScopedAgentMemory,
  ScopedMemoryProject,
  ScopedMemoryState,
  ScopedMemoryTarget,
  UpdateScopedMemoryInput,
} from "@openbot/contracts/ipc";
import type { DynamicRecord } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { Schema } from "effect";
import {
  checkedColumn,
  databaseRow,
  databaseRows,
  requiredNumberColumn,
  requiredStringColumn,
} from "../database/database-rows";
import { withTransaction } from "../database/sqlite-transaction";
import { memoryFactKey } from "../memory-store";
import type { OpenBotDatabase } from "../openbot-database";
import { isPathInside } from "../path-containment";
import { workspaceExcludedFolders } from "./workspace-sandbox";

const SHARD_LIMIT = INPUT_LIMITS.agentMemories;

export class ScopedMemoryError extends Schema.TaggedError<ScopedMemoryError>()("ScopedMemoryError", {
  code: Schema.Literals(["conflict", "project", "owner", "limit", "gone", "text"]),
  message: Schema.String,
}) {}

export class ScopedMemoryStore {
  constructor(private readonly database: OpenBotDatabase) {}

  list(agent: AgentSummary): ScopedMemoryState {
    const projects = scopedMemoryProjects(agent);
    const memories = databaseRows(
      this.database.connection
        .prepare(
          `SELECT memory_id, writer_agent_id, scope, scope_key, text, updated_at, revision
           FROM scoped_agent_memories
           WHERE scope = 'user' OR (scope = 'project' AND scope_key IN (SELECT value FROM json_each(?)))
           ORDER BY updated_at DESC, memory_id`,
        )
        .all(JSON.stringify(projects.map((project) => project.id))),
    ).map((row) => scopedMemoryFromRow(row, agent.id));
    return { projects, memories };
  }

  get(agent: AgentSummary, memoryId: string): ScopedAgentMemory | null {
    const row = databaseRow(
      this.database.connection
        .prepare(
          `SELECT memory_id, writer_agent_id, scope, scope_key, text, updated_at, revision
           FROM scoped_agent_memories WHERE memory_id = ?`,
        )
        .get(memoryId),
    );
    if (!row) return null;
    const memory = scopedMemoryFromRow(row, agent.id);
    return memory.scope === "user" || scopedMemoryProjects(agent).some((project) => project.id === memory.projectId)
      ? memory
      : null;
  }

  writtenScopes(agentId: string): ScopedMemoryTarget[] {
    const rows = databaseRows(
      this.database.connection
        .prepare("SELECT DISTINCT scope, scope_key FROM scoped_agent_memories WHERE writer_agent_id = ?")
        .all(agentId),
    );
    return rows.map((row) =>
      checkedColumn(row, "scope", ["user", "project"] as const) === "project"
        ? { scope: "project", projectId: requiredStringColumn(row, "scope_key") }
        : { scope: "user" },
    );
  }

  create(agent: AgentSummary, input: CreateScopedMemoryInput): ScopedAgentMemory {
    const text = memoryText(input.text);
    const factKey = memoryFactKey(text);
    const scopeKey = assertMemoryTarget(agent, input);
    const db = this.database.connection;
    return withTransaction(db, () => {
      const duplicate = this.#findFact(agent.id, input.scope, scopeKey, factKey);
      if (duplicate) return duplicate;
      const count = db
        .prepare(
          "SELECT count(*) AS count FROM scoped_agent_memories WHERE writer_agent_id = ? AND scope = ? AND scope_key = ?",
        )
        .get(agent.id, input.scope, scopeKey);
      if (Number(count?.count) >= SHARD_LIMIT)
        throw new ScopedMemoryError({ code: "limit", message: sourceText("error.backend.scopedMemoryLimit") });
      const id = randomUUID();
      const updatedAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO scoped_agent_memories
           (memory_id, writer_agent_id, scope, scope_key, text, fact_key, updated_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(id, agent.id, input.scope, scopeKey, text, factKey, updatedAt);
      const target =
        input.scope === "user" ? { scope: input.scope } : { scope: input.scope, projectId: input.projectId };
      return { ...target, id, text, updatedAt, revision: 1, writable: true };
    });
  }

  update(agent: AgentSummary, input: UpdateScopedMemoryInput): ScopedAgentMemory {
    const text = memoryText(input.text);
    const factKey = memoryFactKey(text);
    const db = this.database.connection;
    return withTransaction(db, () => {
      const current = this.#writableMemory(agent, input);
      if (current.text === text) return current;
      const duplicate = this.#findFact(agent.id, current.scope, current.projectId ?? "", factKey);
      if (duplicate && duplicate.id !== current.id) throw revisionConflict();
      const now = new Date().toISOString();
      const updatedAt = now > current.updatedAt ? now : new Date(Date.parse(current.updatedAt) + 1).toISOString();
      db.prepare(
        "UPDATE scoped_agent_memories SET text = ?, fact_key = ?, updated_at = ?, revision = revision + 1 WHERE memory_id = ?",
      ).run(text, factKey, updatedAt, input.memoryId);
      return { ...current, text, updatedAt, revision: current.revision + 1 };
    });
  }

  delete(agent: AgentSummary, input: DeleteScopedMemoryInput): ScopedAgentMemory {
    const db = this.database.connection;
    return withTransaction(db, () => {
      const current = this.#writableMemory(agent, input);
      db.prepare("DELETE FROM scoped_agent_memories WHERE memory_id = ?").run(input.memoryId);
      return current;
    });
  }

  #writableMemory(agent: AgentSummary, input: DeleteScopedMemoryInput): ScopedAgentMemory {
    const current = this.get(agent, input.memoryId);
    if (!current) throw new ScopedMemoryError({ code: "gone", message: sourceText("error.backend.memoryGone") });
    if (!current.writable)
      throw new ScopedMemoryError({ code: "owner", message: sourceText("error.backend.scopedMemoryOwner") });
    if (current.revision !== input.expectedRevision) throw revisionConflict();
    return current;
  }

  #findFact(
    agentId: string,
    scope: ScopedMemoryTarget["scope"],
    scopeKey: string,
    factKey: string,
  ): ScopedAgentMemory | null {
    const row = databaseRow(
      this.database.connection
        .prepare(
          `SELECT memory_id, writer_agent_id, scope, scope_key, text, updated_at, revision
           FROM scoped_agent_memories
           WHERE writer_agent_id = ? AND scope = ? AND scope_key = ? AND fact_key = ?`,
        )
        .get(agentId, scope, scopeKey, factKey),
    );
    return row ? scopedMemoryFromRow(row, agentId) : null;
  }
}

export function scopedMemoryProjects(agent: AgentSummary): ScopedMemoryProject[] {
  const excluded = workspaceExcludedFolders(agent).map(projectKeyPath);
  const projects = new Map<string, ScopedMemoryProject & { folder: string }>();
  const names = new Map<string, number>();
  for (const folder of agent.additionalFolders ?? []) {
    if (!isAbsolute(folder)) continue;
    const path = projectKeyPath(folder);
    if (excluded.some((root) => isPathInside(root, path) || isPathInside(path, root))) continue;
    const id = createHash("sha256").update(path).digest("hex");
    if (projects.has(id)) continue;
    const name = basename(normalize(folder)) || folder;
    projects.set(id, { id, name, folder });
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  return [...projects.values()].map(({ id, name, folder }) => ({
    id,
    name: (names.get(name) ?? 0) > 1 ? folder : name,
  }));
}

function projectKeyPath(folder: string): string {
  const normalized = normalize(folder);
  const path = normalized !== parse(normalized).root && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function assertMemoryTarget(agent: AgentSummary, target: ScopedMemoryTarget): string {
  if (target.scope === "user" && target.projectId === undefined) return "";
  if (target.scope === "project" && scopedMemoryProjects(agent).some(({ id }) => id === target.projectId))
    return target.projectId;
  throw new ScopedMemoryError({ code: "project", message: sourceText("error.backend.scopedMemoryProject") });
}

function scopedMemoryFromRow(row: DynamicRecord, agentId: string): ScopedAgentMemory {
  const scope = checkedColumn(row, "scope", ["user", "project"] as const);
  const data = {
    id: requiredStringColumn(row, "memory_id"),
    text: requiredStringColumn(row, "text"),
    updatedAt: requiredStringColumn(row, "updated_at"),
    revision: requiredNumberColumn(row, "revision"),
    writable: requiredStringColumn(row, "writer_agent_id") === agentId,
  };
  return scope === "project"
    ? { ...data, scope, projectId: requiredStringColumn(row, "scope_key") }
    : { ...data, scope };
}

function memoryText(value: string): string {
  const text = value.trim();
  if (!text) throw new ScopedMemoryError({ code: "text", message: sourceText("error.backend.memoryTextRequired") });
  if (text.length > INPUT_LIMITS.agentMemoryText)
    throw new ScopedMemoryError({ code: "text", message: sourceText("error.backend.memoryTextTooLong") });
  return text;
}

function revisionConflict(): ScopedMemoryError {
  return new ScopedMemoryError({ code: "conflict", message: sourceText("error.backend.scopedMemoryConflict") });
}
