import { SKILL_ACTIVATION_TABLES_AFTER_MIGRATION } from "./0071-skill-activation-audit";
import type { OpenBotMigration } from "./migration";

const AGENT_OUTCOMES_SQL = `
  CREATE TABLE IF NOT EXISTS agent_outcomes (
    outcome_id TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES projection_agents(agent_id) ON DELETE CASCADE,
    title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
    aim TEXT NOT NULL CHECK(length(aim) BETWEEN 1 AND 600),
    project_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('active', 'needs_user', 'paused', 'completed', 'archived')),
    revision INTEGER NOT NULL CHECK(revision >= 1),
    linked_task_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(linked_task_ids_json)),
    linked_routine_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(linked_routine_ids_json)),
    recent_evidence_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(recent_evidence_json)),
    source_kind TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual', 'suggested_work', 'dream')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    PRIMARY KEY(agent_id, outcome_id)
  );
  CREATE INDEX IF NOT EXISTS idx_agent_outcomes_agent_state
    ON agent_outcomes(agent_id, state, updated_at DESC, outcome_id);
  CREATE INDEX IF NOT EXISTS idx_agent_outcomes_agent_updated
    ON agent_outcomes(agent_id, updated_at DESC, outcome_id);
`;

export const AGENT_OUTCOMES_TABLES_AFTER_MIGRATION = {
  ...SKILL_ACTIVATION_TABLES_AFTER_MIGRATION,
  agent_outcomes: [],
};

export const migration: OpenBotMigration = {
  version: 72,
  name: "agent-outcomes",
  up: (db) => db.exec(AGENT_OUTCOMES_SQL),
};
