// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDatabaseAtVersion,
  healthProblems,
  latestAppliedVersion,
  openHarnessDatabase,
  readNormalizedDeclarations,
  readTableRows,
  seedEveryTable,
} from "./migration-harness";
import { SCOPED_MEMORY_TABLES_AFTER_MIGRATION } from "./migrations/0070-scoped-memory-and-dreams";
import { AGENT_OUTCOMES_TABLES_AFTER_MIGRATION } from "./migrations/0072-agent-outcomes";
import { LATEST_SCHEMA_VERSION, migrateOpenBotDatabase, NewerDatabaseError } from "./openbot-database-schema";

const VERSION = 70;
const connections: DatabaseSync[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
});

function openPrevious(): DatabaseSync {
  const db = openHarnessDatabase();
  connections.push(db);
  buildDatabaseAtVersion(db, VERSION - 1);
  seedEveryTable(db);
  return db;
}

describe("scoped memory and dream migration", () => {
  it("adds empty stores and keeps all prior rows through restart", () => {
    const db = openPrevious();
    const before = readTableRows(db);
    migrateOpenBotDatabase(db);
    const after = readTableRows(db);
    for (const [table, data] of before) expect(after.get(table), table).toEqual(data);
    for (const table of Object.keys({
      ...SCOPED_MEMORY_TABLES_AFTER_MIGRATION,
      ...AGENT_OUTCOMES_TABLES_AFTER_MIGRATION,
    }))
      expect(after.get(table)?.rows).toEqual([]);
    expect(latestAppliedVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(healthProblems(db)).toEqual([]);
    migrateOpenBotDatabase(db);
    expect(readTableRows(db)).toEqual(after);
  });

  it("rolls back all added stores and the migration marker on failure, and retries", () => {
    const db = openPrevious();
    const schema = readNormalizedDeclarations(db);
    const rows = readTableRows(db);
    db.exec(`CREATE TEMP TRIGGER fail_memory_upgrade BEFORE INSERT ON schema_migrations WHEN new.version = ${VERSION}
      BEGIN SELECT RAISE(ABORT, 'fixture failed to write migration marker'); END;`);
    expect(() => migrateOpenBotDatabase(db)).toThrow("migration to version 70 failed");
    expect(latestAppliedVersion(db)).toBe(VERSION - 1);
    expect(readNormalizedDeclarations(db)).toEqual(schema);
    expect(readTableRows(db)).toEqual(rows);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.exec("DROP TRIGGER fail_memory_upgrade");
    migrateOpenBotDatabase(db);
    expect(latestAppliedVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(healthProblems(db)).toEqual([]);
  });

  it("refuses a missing marker and a database from a newer application without changing rows", () => {
    const db = openPrevious();
    migrateOpenBotDatabase(db);
    const schema = readNormalizedDeclarations(db);
    const rows = readTableRows(db);
    db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(VERSION - 1);
    expect(() => migrateOpenBotDatabase(db)).toThrow("history is missing version 69");
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(VERSION - 1, "2026-11-25");
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(
      LATEST_SCHEMA_VERSION + 1,
      "2026-11-25",
    );
    expect(() => migrateOpenBotDatabase(db)).toThrow(NewerDatabaseError);
    expect(readNormalizedDeclarations(db)).toEqual(schema);
    expect(readTableRows(db)).toEqual(rows);
  });
});
