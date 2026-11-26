import type { OpenBotMigration } from "./migration";

const SKILL_ACTIVATION_AUDIT_SQL = `
  CREATE TABLE IF NOT EXISTS agent_skill_activations (
    agent_id TEXT NOT NULL REFERENCES projection_agents(agent_id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    stage TEXT NOT NULL CHECK(stage IN ('match', 'load', 'verified_result')),
    skill_id TEXT,
    slug TEXT NOT NULL CHECK(length(slug) BETWEEN 1 AND 128),
    revision INTEGER CHECK(revision IS NULL OR revision > 0),
    origin TEXT NOT NULL CHECK(origin IN ('local', 'marketplace', 'managed', 'workspace', 'home', 'unknown')),
    source TEXT NOT NULL CHECK(source IN ('mcp_search', 'mcp_read', 'native_read', 'tool_skill', 'settled_turn')),
    reason TEXT,
    occurred_at TEXT NOT NULL,
    PRIMARY KEY(agent_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS agent_skill_activations_recent
    ON agent_skill_activations(agent_id, occurred_at DESC, event_id DESC);
  CREATE INDEX IF NOT EXISTS agent_skill_activations_turn
    ON agent_skill_activations(agent_id, turn_id, stage);
`;

export const SKILL_ACTIVATION_TABLES_AFTER_MIGRATION = {
  agent_skill_activations: [],
};

export const migration: OpenBotMigration = {
  version: 71,
  name: "skill-activation-audit",
  up: (db) => db.exec(SKILL_ACTIVATION_AUDIT_SQL),
};
