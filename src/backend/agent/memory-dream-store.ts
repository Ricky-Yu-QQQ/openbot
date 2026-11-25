import { randomUUID } from "node:crypto";
import { databaseRows, requiredStringColumn } from "../database/database-rows";
import { withTransaction } from "../database/sqlite-transaction";
import type { OpenBotDatabase } from "../openbot-database";
import type { DreamEvidence } from "./memory-dream-prompt";

const EVIDENCE_PER_AGENT = 12;
const REFRESH_INTERVAL_MS = 24 * 60 * 60_000;

export interface StoredDreamEvidence extends DreamEvidence {
  threadId: string | null;
}

export class MemoryDreamStore {
  constructor(readonly database: OpenBotDatabase) {}

  record(agentId: string, turnId: string, entry: Omit<StoredDreamEvidence, "id">): void {
    const db = this.database.connection;
    withTransaction(db, () => {
      db.prepare(
        `INSERT INTO agent_memory_dream_evidence
         (agent_id, turn_id, thread_id, evidence_id, occurred_at, user_text, assistant_text)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, turn_id) DO NOTHING`,
      ).run(agentId, turnId, entry.threadId, randomUUID(), entry.occurredAt, entry.user, entry.assistant);
      db.prepare(
        `DELETE FROM agent_memory_dream_evidence
         WHERE agent_id = ? AND evidence_id IN (
           SELECT evidence_id FROM agent_memory_dream_evidence
           WHERE agent_id = ? ORDER BY occurred_at DESC, rowid DESC LIMIT -1 OFFSET ?
         )`,
      ).run(agentId, agentId, EVIDENCE_PER_AGENT);
    });
  }

  pendingAgents(): string[] {
    return databaseRows(
      this.database.connection
        .prepare(
          "SELECT agent_id FROM agent_memory_dream_evidence GROUP BY agent_id ORDER BY MIN(occurred_at), agent_id",
        )
        .all(),
    ).map((row) => requiredStringColumn(row, "agent_id"));
  }

  evidence(agentId: string): StoredDreamEvidence[] {
    return databaseRows(
      this.database.connection
        .prepare(
          `SELECT evidence_id, thread_id, occurred_at, user_text, assistant_text
           FROM agent_memory_dream_evidence WHERE agent_id = ? ORDER BY occurred_at, rowid`,
        )
        .all(agentId),
    ).map((row) => ({
      id: requiredStringColumn(row, "evidence_id"),
      threadId: typeof row.thread_id === "string" ? row.thread_id : null,
      occurredAt: Number(row.occurred_at),
      user: requiredStringColumn(row, "user_text"),
      assistant: requiredStringColumn(row, "assistant_text"),
    }));
  }

  stillPending(agentId: string, entries: readonly StoredDreamEvidence[]): boolean {
    const exists = this.database.connection.prepare(
      "SELECT 1 FROM agent_memory_dream_evidence WHERE agent_id = ? AND evidence_id = ?",
    );
    return entries.every(({ id }) => exists.get(agentId, id) !== undefined);
  }

  temporalDue(agentId: string, now: number): boolean {
    const row = this.database.connection
      .prepare("SELECT next_refresh_at FROM agent_memory_dream_state WHERE agent_id = ?")
      .get(agentId);
    return !row || Number(row.next_refresh_at) <= now;
  }

  finish(agentId: string, entries: readonly StoredDreamEvidence[], refreshedAt?: number): void {
    const db = this.database.connection;
    const remove = db.prepare("DELETE FROM agent_memory_dream_evidence WHERE agent_id = ? AND evidence_id = ?");
    for (const { id } of entries) remove.run(agentId, id);
    if (refreshedAt !== undefined)
      db.prepare(
        `INSERT INTO agent_memory_dream_state (agent_id, next_refresh_at) VALUES (?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET next_refresh_at = excluded.next_refresh_at`,
      ).run(agentId, refreshedAt + REFRESH_INTERVAL_MS);
  }

  forgetThread(agentId: string, threadId: string | null): void {
    this.database.connection
      .prepare("DELETE FROM agent_memory_dream_evidence WHERE agent_id = ? AND thread_id IS ?")
      .run(agentId, threadId);
  }

  forgetAgent(agentId: string): void {
    const db = this.database.connection;
    withTransaction(db, () => {
      db.prepare("DELETE FROM agent_memory_dream_evidence WHERE agent_id = ?").run(agentId);
      db.prepare("DELETE FROM agent_memory_dream_state WHERE agent_id = ?").run(agentId);
    });
  }
}
