import type { OpenBotMigration } from "./migration";

const SCOPED_MEMORY_AND_DREAMS_SQL = `
  CREATE TABLE IF NOT EXISTS scoped_agent_memories (
    memory_id TEXT PRIMARY KEY,
    writer_agent_id TEXT NOT NULL REFERENCES projection_agents(agent_id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK(scope IN ('user', 'project')),
    scope_key TEXT NOT NULL CHECK((scope = 'user' AND scope_key = '') OR (scope = 'project' AND length(scope_key) = 64)),
    text TEXT NOT NULL,
    fact_key TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    UNIQUE(writer_agent_id, scope, scope_key, fact_key)
  );
  CREATE INDEX IF NOT EXISTS scoped_agent_memories_scope ON scoped_agent_memories(scope, scope_key, updated_at DESC, memory_id);
  CREATE TABLE IF NOT EXISTS agent_memory_explicit (
    memory_id TEXT PRIMARY KEY REFERENCES projection_agent_memories(memory_id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS agent_memory_tombstones (
    agent_id TEXT NOT NULL REFERENCES projection_agents(agent_id) ON DELETE CASCADE,
    fact_hash TEXT NOT NULL,
    PRIMARY KEY(agent_id, fact_hash)
  );
  CREATE TABLE IF NOT EXISTS agent_memory_dream_evidence (
    agent_id TEXT NOT NULL REFERENCES projection_agents(agent_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    thread_id TEXT,
    evidence_id TEXT NOT NULL UNIQUE,
    occurred_at INTEGER NOT NULL,
    user_text TEXT NOT NULL,
    assistant_text TEXT NOT NULL,
    PRIMARY KEY(agent_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS agent_memory_dream_evidence_recent
    ON agent_memory_dream_evidence(agent_id, occurred_at DESC, evidence_id DESC);
  CREATE TABLE IF NOT EXISTS agent_memory_dream_state (
    agent_id TEXT PRIMARY KEY REFERENCES projection_agents(agent_id) ON DELETE CASCADE,
    next_refresh_at INTEGER NOT NULL
  );
`;

export const SCOPED_MEMORY_TABLES_AFTER_MIGRATION = {
  scoped_agent_memories: [],
  agent_memory_explicit: [],
  agent_memory_tombstones: [],
  agent_memory_dream_evidence: [],
  agent_memory_dream_state: [],
};

export const migration: OpenBotMigration = {
  version: 70,
  name: "scoped-memory-and-dreams",
  up: (db) => db.exec(SCOPED_MEMORY_AND_DREAMS_SQL),
};
