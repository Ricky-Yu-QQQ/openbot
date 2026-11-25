import { createHash } from "node:crypto";
import { AGENT_MEMORY_CONTEXT_BUDGET_BYTES, essentialMemoryBytes } from "@openbot/contracts/agent-memory-context";
import type { AgentMemory, ConversationMemoryChange } from "@openbot/contracts/ipc";
import type { AgentMemoryStore } from "../agent-memory-store";
import { databaseRows, requiredStringColumn } from "../database/database-rows";
import { withTransaction } from "../database/sqlite-transaction";
import { memoryFactKey, normalizeMemorySite } from "../memory-store";
import type { MemoryReviewOperation } from "./memory-dream-prompt";

interface ReviewEntry {
  memory: AgentMemory;
  inclusion: "essential" | "searchable";
  userControlled: boolean;
  explicit: boolean;
}

export interface MemoryReviewBase {
  epoch: number;
  fingerprint: string;
  limit: number;
  essentialBytes: number;
  memories: ReviewEntry[];
}

export interface MemoryDreamCommit {
  outcome: "committed" | "stale" | "invalid";
  changes: ConversationMemoryChange[];
}

type PlannedOperation =
  | { type: "forget"; memory: AgentMemory }
  | { type: "add" | "update"; previous: AgentMemory | null; entry: ReviewEntry };

export class PrivateMemoryDreamStore {
  readonly #memories: AgentMemoryStore;

  constructor(memories: AgentMemoryStore) {
    this.#memories = memories;
  }

  snapshot(agentId: string, epoch: number): MemoryReviewBase {
    const selections = new Map(this.#memories.listSelections(agentId).map((entry) => [entry.memoryId, entry]));
    const explicit = new Set(
      databaseRows(
        this.#memories.database.connection
          .prepare(
            `SELECT e.memory_id FROM agent_memory_explicit e JOIN projection_agent_memories m ON m.memory_id = e.memory_id
             WHERE m.agent_id = ?`,
          )
          .all(agentId),
      ).map((row) => requiredStringColumn(row, "memory_id")),
    );
    const memories = this.#memories.list(agentId).map((memory): ReviewEntry => {
      const selection = selections.get(memory.id);
      return {
        memory,
        inclusion: selection?.inclusion ?? "searchable",
        userControlled: selection?.userControlled ?? false,
        explicit: memory.origin === "manual" || explicit.has(memory.id),
      };
    });
    const limit = this.#memories.limit();
    return {
      epoch,
      fingerprint: hash(JSON.stringify([epoch, limit, memories, [...selections.values()]])),
      limit,
      essentialBytes: essentialMemoryBytes(essentialMemories(memories)),
      memories,
    };
  }

  protect(memory: AgentMemory): void {
    const db = this.#memories.database.connection;
    db.prepare("INSERT OR IGNORE INTO agent_memory_explicit(memory_id) VALUES (?)").run(memory.id);
    db.prepare("DELETE FROM agent_memory_tombstones WHERE agent_id = ? AND fact_hash = ?").run(
      memory.agentId,
      hash(memoryFactKey(memory.text)),
    );
  }

  changedExplicit(previous: AgentMemory | null, memory: AgentMemory): void {
    if (previous && memoryFactKey(previous.text) !== memoryFactKey(memory.text)) this.tombstone(previous);
    this.protect(memory);
  }

  tombstone(memory: AgentMemory): void {
    this.#memories.database.connection
      .prepare("INSERT OR IGNORE INTO agent_memory_tombstones(agent_id, fact_hash) VALUES (?, ?)")
      .run(memory.agentId, hash(memoryFactKey(memory.text)));
  }

  apply(
    agentId: string,
    epoch: number,
    base: MemoryReviewBase,
    operations: readonly MemoryReviewOperation[],
    turnId: string,
  ): MemoryDreamCommit {
    const db = this.#memories.database.connection;
    return withTransaction(db, () => {
      const current = this.snapshot(agentId, epoch);
      if (current.fingerprint !== base.fingerprint) return { outcome: "stale", changes: [] };
      const tombstone = db.prepare("SELECT 1 FROM agent_memory_tombstones WHERE agent_id = ? AND fact_hash = ?");
      const plan = planChanges(current, operations, (key) => Boolean(tombstone.get(agentId, hash(key))));
      if (!plan) return { outcome: "invalid", changes: [] };
      return { outcome: "committed", changes: this.#commit(agentId, turnId, plan) };
    });
  }

  #commit(agentId: string, turnId: string, plan: readonly PlannedOperation[]): ConversationMemoryChange[] {
    const changes: ConversationMemoryChange[] = [];
    const promotions: string[] = [];
    for (const step of plan) {
      if (step.type === "forget") {
        if (!this.#memories.delete(agentId, step.memory.id)) throw new Error("Dream memory changed before deletion.");
        changes.push({ memoryId: step.memory.id, action: "forgotten", text: step.memory.text });
      } else if (step.previous) this.#select(agentId, step.previous.id, "searchable");
    }
    for (const step of plan) {
      if (step.type === "forget") continue;
      const { entry, previous } = step;
      const memory = this.#memories.saveAutomatic({
        agentId,
        ...(previous ? { memoryId: previous.id } : {}),
        text: entry.memory.text,
        sourceTurnId: turnId,
        ...(entry.memory.site ? { site: entry.memory.site } : {}),
      });
      if (!memory) throw new Error("Dream memory changed before writing.");
      if (entry.inclusion === "essential") promotions.push(memory.id);
      changes.push(
        previous
          ? { memoryId: memory.id, action: "updated", text: memory.text, previousText: previous.text }
          : { memoryId: memory.id, action: "saved", text: memory.text },
      );
    }
    for (const memoryId of promotions) this.#select(agentId, memoryId, "essential");
    return changes;
  }

  #select(agentId: string, memoryId: string, inclusion: ReviewEntry["inclusion"]): void {
    const selection = this.#memories.getSelection(agentId, memoryId);
    if (selection && selection.inclusion !== inclusion)
      this.#memories.setInclusions(agentId, [{ memoryId, inclusion, expectedRevision: selection.revision }], "agent");
  }
}

function planChanges(
  base: MemoryReviewBase,
  operations: readonly MemoryReviewOperation[],
  tombstoned: (key: string) => boolean,
): PlannedOperation[] | null {
  const byId = new Map(base.memories.map((entry) => [entry.memory.id, entry]));
  const projected = new Map(byId);
  const touched = new Set<string>();
  const plan: PlannedOperation[] = [];
  let additions = 0;
  for (const operation of operations) {
    const previous = operation.type === "add" ? undefined : byId.get(operation.memoryId);
    if (operation.type !== "add") {
      if (!previous || previous.userControlled || previous.explicit || touched.has(operation.memoryId)) return null;
      touched.add(operation.memoryId);
    }
    if (operation.type === "forget" && previous) {
      projected.delete(previous.memory.id);
      plan.push({ type: "forget", memory: previous.memory });
      continue;
    }
    if (operation.type === "forget") return null;
    const text = operation.text.trim();
    const key = memoryFactKey(text);
    if (!key) return null;
    if (tombstoned(key)) continue;
    const collision = [...projected.values()].some(
      (entry) => entry.memory.id !== previous?.memory.id && memoryFactKey(entry.memory.text) === key,
    );
    if (collision) {
      if (operation.type === "add") continue;
      return null;
    }
    const inclusion = operation.inclusion ?? previous?.inclusion ?? "searchable";
    const site = (operation.site ? normalizeMemorySite(operation.site) : null) ?? previous?.memory.site;
    if (previous && previous.memory.text === text && previous.memory.site === site && previous.inclusion === inclusion)
      continue;
    const memory: AgentMemory = {
      id: previous?.memory.id ?? `00000000-0000-0000-0000-${String(++additions).padStart(12, "0")}`,
      agentId: previous?.memory.agentId ?? "",
      origin: "automatic",
      sourceTurnId: null,
      createdAt: previous?.memory.createdAt ?? "",
      updatedAt: previous?.memory.updatedAt ?? "",
      text,
      ...(site ? { site } : {}),
    };
    const entry = { memory, inclusion, explicit: false, userControlled: false };
    projected.set(memory.id, entry);
    plan.push({ type: operation.type, previous: previous?.memory ?? null, entry });
  }
  if (additions > 0 && projected.size > base.limit) return null;
  if (essentialMemoryBytes(essentialMemories([...projected.values()])) > AGENT_MEMORY_CONTEXT_BUDGET_BYTES) return null;
  return plan;
}

function essentialMemories(memories: readonly ReviewEntry[]): AgentMemory[] {
  return memories.filter((entry) => entry.inclusion === "essential").map(({ memory }) => memory);
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
