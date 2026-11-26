import { isOneOf } from "@openbot/contracts/runtime-values";
import { databaseRows, requiredStringColumn } from "../database/database-rows";
import type { OpenBotDatabase } from "../openbot-database";
import type { InstalledSkillOrigin } from "./skill-metadata";

export type SkillActivationStage = "match" | "load" | "verified_result";
export type SkillActivationSource = "mcp_search" | "mcp_read" | "native_read" | "tool_skill" | "settled_turn";

export interface SkillActivationRecord {
  readonly agentId: string;
  readonly eventId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly provider: string;
  readonly stage: SkillActivationStage;
  readonly skillId: string | null;
  readonly slug: string;
  readonly revision: number | null;
  readonly origin: InstalledSkillOrigin;
  readonly source: SkillActivationSource;
  readonly reason: string | null;
  readonly occurredAt: string;
}

const STAGES = ["match", "load", "verified_result"] as const;
const ORIGINS = ["local", "marketplace", "managed", "workspace", "home", "unknown"] as const;
const SOURCES = ["mcp_search", "mcp_read", "native_read", "tool_skill", "settled_turn"] as const;

export class SkillActivationStore {
  constructor(readonly database: OpenBotDatabase) {}

  record(entry: SkillActivationRecord): boolean {
    const result = this.database.connection
      .prepare(
        `INSERT OR IGNORE INTO agent_skill_activations (
          agent_id, event_id, session_id, turn_id, provider,
          stage, skill_id, slug, revision, origin, source, reason, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.agentId,
        entry.eventId,
        entry.sessionId,
        entry.turnId,
        entry.provider,
        entry.stage,
        entry.skillId,
        entry.slug,
        entry.revision,
        entry.origin,
        entry.source,
        entry.reason,
        entry.occurredAt,
      );
    return Number(result.changes) > 0;
  }

  recordSettledTurn(input: {
    agentId: string;
    sessionId: string;
    turnId: string;
    provider: string;
    occurredAt?: string;
  }): number {
    const rows = databaseRows(
      this.database.connection
        .prepare(
          `SELECT DISTINCT skill_id, slug, revision, origin
           FROM agent_skill_activations
           WHERE agent_id = ? AND turn_id = ? AND stage = 'load'`,
        )
        .all(input.agentId, input.turnId),
    );
    const occurredAt = input.occurredAt ?? new Date().toISOString();
    let recorded = 0;
    for (const row of rows) {
      const slug = requiredStringColumn(row, "slug");
      const rawOrigin = requiredStringColumn(row, "origin");
      const origin: InstalledSkillOrigin = isOneOf(ORIGINS, rawOrigin) ? rawOrigin : "unknown";
      const skillId = typeof row.skill_id === "string" ? row.skill_id : null;
      const revision = typeof row.revision === "number" && Number.isInteger(row.revision) ? row.revision : null;
      if (
        this.record({
          agentId: input.agentId,
          eventId: `verified:${input.sessionId}:${input.turnId}:${slug}`,
          sessionId: input.sessionId,
          turnId: input.turnId,
          provider: input.provider,
          stage: "verified_result",
          skillId,
          slug,
          revision,
          origin,
          source: "settled_turn",
          reason: null,
          occurredAt,
        })
      ) {
        recorded += 1;
      }
    }
    return recorded;
  }

  listForAgent(
    agentId: string,
    options: { turnId?: string; stage?: SkillActivationStage; limit?: number } = {},
  ): SkillActivationRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const conditions = ["agent_id = ?"];
    const params: Array<string | number> = [agentId];
    if (options.turnId !== undefined) {
      conditions.push("turn_id = ?");
      params.push(options.turnId);
    }
    if (options.stage !== undefined) {
      conditions.push("stage = ?");
      params.push(options.stage);
    }
    params.push(limit);
    return databaseRows(
      this.database.connection
        .prepare(
          `SELECT agent_id, event_id, session_id, turn_id, provider, stage, skill_id, slug, revision, origin, source, reason, occurred_at
           FROM agent_skill_activations
           WHERE ${conditions.join(" AND ")}
           ORDER BY occurred_at DESC, event_id DESC
           LIMIT ?`,
        )
        .all(...params),
    ).map((row) => {
      const rawStage = requiredStringColumn(row, "stage");
      const rawOrigin = requiredStringColumn(row, "origin");
      const rawSource = requiredStringColumn(row, "source");
      return {
        agentId: requiredStringColumn(row, "agent_id"),
        eventId: requiredStringColumn(row, "event_id"),
        sessionId: requiredStringColumn(row, "session_id"),
        turnId: requiredStringColumn(row, "turn_id"),
        provider: requiredStringColumn(row, "provider"),
        stage: isOneOf(STAGES, rawStage) ? rawStage : "load",
        skillId: typeof row.skill_id === "string" ? row.skill_id : null,
        slug: requiredStringColumn(row, "slug"),
        revision: typeof row.revision === "number" && Number.isInteger(row.revision) ? row.revision : null,
        origin: isOneOf(ORIGINS, rawOrigin) ? rawOrigin : "unknown",
        source: isOneOf(SOURCES, rawSource) ? rawSource : "native_read",
        reason: typeof row.reason === "string" ? row.reason : null,
        occurredAt: requiredStringColumn(row, "occurred_at"),
      };
    });
  }
}
