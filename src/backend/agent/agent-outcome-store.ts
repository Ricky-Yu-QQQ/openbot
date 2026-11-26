import { randomUUID } from "node:crypto";
import {
  AGENT_OUTCOME_ACTIVE_LIMIT,
  AGENT_OUTCOME_AIM_LIMIT,
  AGENT_OUTCOME_EVIDENCE_LIMIT,
  AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT,
  AGENT_OUTCOME_LINK_LIMIT,
  AGENT_OUTCOME_SOURCE_KINDS,
  AGENT_OUTCOME_STORED_STATES,
  AGENT_OUTCOME_TITLE_LIMIT,
  type AgentOutcomeEvidence,
  type AgentOutcomeSourceKind,
  type AgentOutcomeStoredState,
  type CreateAgentOutcomeInput,
  type DeleteAgentOutcomeInput,
  isAgentOutcomeEvidence,
  type UpdateAgentOutcomeInput,
} from "@openbot/contracts/ipc";
import { type DynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { redactText } from "@openbot/logging";
import { Schema } from "effect";
import {
  checkedColumn,
  databaseRow,
  databaseRows,
  optionalStringColumn,
  requiredNumberColumn,
  requiredStringColumn,
} from "../database/database-rows";
import { withTransaction } from "../database/sqlite-transaction";
import type { OpenBotDatabase } from "../openbot-database";

export type AgentOutcomeErrorCode = "conflict" | "gone" | "limit" | "project" | "invalid";

export class AgentOutcomeError extends Schema.TaggedError<AgentOutcomeError>()("AgentOutcomeError", {
  code: Schema.Literals(["conflict", "gone", "limit", "project", "invalid"]),
  message: Schema.String,
}) {}

export interface StoredAgentOutcome {
  id: string;
  agentId: string;
  title: string;
  aim: string;
  projectId: string | null;
  state: AgentOutcomeStoredState;
  revision: number;
  linkedTaskIds: string[];
  linkedRoutineIds: string[];
  recentEvidence: AgentOutcomeEvidence[];
  sourceKind: AgentOutcomeSourceKind;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface AgentOutcomeEvidenceMatcher {
  outcomeId?: string;
  taskId?: string;
  routineId?: string;
}

export interface AgentOutcomeStoreOptions {
  database: OpenBotDatabase;
  now?: () => Date;
  createId?: () => string;
}

function normalizeText(value: string, maxLength: number): string {
  const trimmed = redactText(value).trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new AgentOutcomeError({ code: "invalid", message: sourceText("error.backend.outcomeInvalid") });
  }
  return trimmed;
}

function normalizeSummary(value: string): string {
  const cleaned = redactText(value).replace(/\s+/gu, " ").trim();
  if (cleaned.length <= AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT) return cleaned;
  return `${cleaned.slice(0, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT - 1)}…`;
}

function normalizeIdList(ids: readonly string[] | undefined): string[] {
  if (!ids) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 128 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
    if (unique.length >= AGENT_OUTCOME_LINK_LIMIT) break;
  }
  return unique;
}

function parseIdList(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return normalizeIdList(parsed.filter(isString));
  } catch {
    return [];
  }
}

function parseEvidenceList(json: string): AgentOutcomeEvidence[] {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isAgentOutcomeEvidence).slice(0, AGENT_OUTCOME_EVIDENCE_LIMIT);
  } catch {
    return [];
  }
}

function storedState(row: DynamicRecord): AgentOutcomeStoredState {
  const raw = requiredStringColumn(row, "state");
  if (raw === "needs_user") return "active";
  return checkedColumn(row, "state", AGENT_OUTCOME_STORED_STATES);
}

function fromRow(row: DynamicRecord): StoredAgentOutcome {
  return {
    id: requiredStringColumn(row, "outcome_id"),
    agentId: requiredStringColumn(row, "agent_id"),
    title: requiredStringColumn(row, "title"),
    aim: requiredStringColumn(row, "aim"),
    projectId: optionalStringColumn(row, "project_id"),
    state: storedState(row),
    revision: requiredNumberColumn(row, "revision"),
    linkedTaskIds: parseIdList(requiredStringColumn(row, "linked_task_ids_json")),
    linkedRoutineIds: parseIdList(requiredStringColumn(row, "linked_routine_ids_json")),
    recentEvidence: parseEvidenceList(requiredStringColumn(row, "recent_evidence_json")),
    sourceKind: checkedColumn(row, "source_kind", AGENT_OUTCOME_SOURCE_KINDS),
    createdAt: requiredStringColumn(row, "created_at"),
    updatedAt: requiredStringColumn(row, "updated_at"),
    completedAt: optionalStringColumn(row, "completed_at"),
  };
}

export class AgentOutcomeStore {
  readonly #database: OpenBotDatabase;
  readonly #now: () => Date;
  readonly #createId: () => string;

  constructor(options: OpenBotDatabase | AgentOutcomeStoreOptions) {
    if ("connection" in options) {
      this.#database = options;
      this.#now = () => new Date();
      this.#createId = () => `outcome-${randomUUID()}`;
    } else {
      this.#database = options.database;
      this.#now = options.now ?? (() => new Date());
      this.#createId = options.createId ?? (() => `outcome-${randomUUID()}`);
    }
  }

  list(agentId: string): StoredAgentOutcome[] {
    return databaseRows(
      this.#database.connection
        .prepare(
          `SELECT outcome_id, agent_id, title, aim, project_id, state, revision,
                  linked_task_ids_json, linked_routine_ids_json, recent_evidence_json,
                  source_kind, created_at, updated_at, completed_at
           FROM agent_outcomes
           WHERE agent_id = ?
           ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'needs_user' THEN 0 WHEN 'paused' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END,
                    updated_at DESC, outcome_id ASC`,
        )
        .all(agentId),
    ).map(fromRow);
  }

  get(agentId: string, outcomeId: string): StoredAgentOutcome | null {
    const row = databaseRow(
      this.#database.connection
        .prepare(
          `SELECT outcome_id, agent_id, title, aim, project_id, state, revision,
                  linked_task_ids_json, linked_routine_ids_json, recent_evidence_json,
                  source_kind, created_at, updated_at, completed_at
           FROM agent_outcomes
           WHERE agent_id = ? AND outcome_id = ?`,
        )
        .get(agentId, outcomeId),
    );
    return row ? fromRow(row) : null;
  }

  countActive(agentId: string): number {
    const row = databaseRow(
      this.#database.connection
        .prepare(
          "SELECT COUNT(*) AS count FROM agent_outcomes WHERE agent_id = ? AND state IN ('active', 'needs_user')",
        )
        .get(agentId),
    );
    return row ? requiredNumberColumn(row, "count") : 0;
  }

  create(input: CreateAgentOutcomeInput): StoredAgentOutcome {
    const title = normalizeText(input.title, AGENT_OUTCOME_TITLE_LIMIT);
    const aim = normalizeText(input.aim, AGENT_OUTCOME_AIM_LIMIT);
    const linkedTaskIds = normalizeIdList(input.linkedTaskIds);
    const linkedRoutineIds = normalizeIdList(input.linkedRoutineIds);
    const sourceKind = input.sourceKind ?? "manual";
    const projectId = input.projectId ?? null;
    const db = this.#database.connection;
    return withTransaction(db, () => {
      if (this.countActive(input.agentId) >= AGENT_OUTCOME_ACTIVE_LIMIT) {
        throw new AgentOutcomeError({
          code: "limit",
          message: sourceText("error.backend.outcomeLimit", { count: AGENT_OUTCOME_ACTIVE_LIMIT }),
        });
      }
      const outcomeId = this.#createId();
      const now = this.#now().toISOString();
      db.prepare(
        `INSERT INTO agent_outcomes (
           outcome_id, agent_id, title, aim, project_id, state, revision,
           linked_task_ids_json, linked_routine_ids_json, recent_evidence_json,
           source_kind, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?, '[]', ?, ?, ?, NULL)`,
      ).run(
        outcomeId,
        input.agentId,
        title,
        aim,
        projectId,
        JSON.stringify(linkedTaskIds),
        JSON.stringify(linkedRoutineIds),
        sourceKind,
        now,
        now,
      );
      const created = this.get(input.agentId, outcomeId);
      if (!created) throw new AgentOutcomeError({ code: "gone", message: sourceText("error.backend.outcomeGone") });
      return created;
    });
  }

  update(input: UpdateAgentOutcomeInput): StoredAgentOutcome {
    const db = this.#database.connection;
    return withTransaction(db, () => {
      const current = this.get(input.agentId, input.outcomeId);
      if (!current) throw new AgentOutcomeError({ code: "gone", message: sourceText("error.backend.outcomeGone") });
      if (current.revision !== input.expectedRevision) {
        throw new AgentOutcomeError({ code: "conflict", message: sourceText("error.backend.outcomeConflict") });
      }
      const nextState = input.state ?? current.state;
      if (current.state !== "active" && nextState === "active") {
        if (this.countActive(input.agentId) >= AGENT_OUTCOME_ACTIVE_LIMIT) {
          throw new AgentOutcomeError({
            code: "limit",
            message: sourceText("error.backend.outcomeLimit", { count: AGENT_OUTCOME_ACTIVE_LIMIT }),
          });
        }
      }
      const nextTitle =
        input.title === undefined ? current.title : normalizeText(input.title, AGENT_OUTCOME_TITLE_LIMIT);
      const nextAim = input.aim === undefined ? current.aim : normalizeText(input.aim, AGENT_OUTCOME_AIM_LIMIT);
      const nextProjectId = input.projectId === undefined ? current.projectId : input.projectId;
      const nextLinkedTaskIds =
        input.linkedTaskIds === undefined ? current.linkedTaskIds : normalizeIdList(input.linkedTaskIds);
      const nextLinkedRoutineIds =
        input.linkedRoutineIds === undefined ? current.linkedRoutineIds : normalizeIdList(input.linkedRoutineIds);
      const now = this.#monotonicIso(current.updatedAt);
      const nextCompletedAt =
        nextState === "completed" ? (current.completedAt ?? now) : nextState === "active" ? null : current.completedAt;
      db.prepare(
        `UPDATE agent_outcomes
         SET title = ?, aim = ?, project_id = ?, state = ?, revision = revision + 1,
             linked_task_ids_json = ?, linked_routine_ids_json = ?, updated_at = ?, completed_at = ?
         WHERE agent_id = ? AND outcome_id = ?`,
      ).run(
        nextTitle,
        nextAim,
        nextProjectId,
        nextState,
        JSON.stringify(nextLinkedTaskIds),
        JSON.stringify(nextLinkedRoutineIds),
        now,
        nextCompletedAt,
        input.agentId,
        input.outcomeId,
      );
      const updated = this.get(input.agentId, input.outcomeId);
      if (!updated) throw new AgentOutcomeError({ code: "gone", message: sourceText("error.backend.outcomeGone") });
      return updated;
    });
  }

  delete(input: DeleteAgentOutcomeInput): void {
    const db = this.#database.connection;
    withTransaction(db, () => {
      const current = this.get(input.agentId, input.outcomeId);
      if (!current) throw new AgentOutcomeError({ code: "gone", message: sourceText("error.backend.outcomeGone") });
      if (current.revision !== input.expectedRevision) {
        throw new AgentOutcomeError({ code: "conflict", message: sourceText("error.backend.outcomeConflict") });
      }
      db.prepare("DELETE FROM agent_outcomes WHERE agent_id = ? AND outcome_id = ?").run(
        input.agentId,
        input.outcomeId,
      );
    });
  }

  recordEvidence(agentId: string, matcher: AgentOutcomeEvidenceMatcher, rawEntry: AgentOutcomeEvidence): string[] {
    const entry: AgentOutcomeEvidence = {
      ...rawEntry,
      summary: normalizeSummary(rawEntry.summary),
    };
    const db = this.#database.connection;
    return withTransaction(db, () => {
      const activeRows = this.list(agentId).filter((outcome) => outcome.state === "active");
      const matchedIds: string[] = [];
      for (const outcome of activeRows) {
        const matches =
          (matcher.outcomeId !== undefined && outcome.id === matcher.outcomeId) ||
          (matcher.taskId !== undefined && outcome.linkedTaskIds.includes(matcher.taskId)) ||
          (matcher.routineId !== undefined && outcome.linkedRoutineIds.includes(matcher.routineId));
        if (!matches) continue;
        if (outcome.recentEvidence.some((existing) => existing.eventId === entry.eventId)) continue;
        const nextEvidence = [entry, ...outcome.recentEvidence]
          .sort(
            (left, right) =>
              right.occurredAt.localeCompare(left.occurredAt) || left.eventId.localeCompare(right.eventId),
          )
          .slice(0, AGENT_OUTCOME_EVIDENCE_LIMIT);
        const now = this.#monotonicIso(outcome.updatedAt);
        db.prepare(
          "UPDATE agent_outcomes SET recent_evidence_json = ?, updated_at = ? WHERE agent_id = ? AND outcome_id = ?",
        ).run(JSON.stringify(nextEvidence), now, agentId, outcome.id);
        matchedIds.push(outcome.id);
      }
      return matchedIds;
    });
  }

  hasOnlyStoppedOutcomesForTask(agentId: string, taskId: string): boolean {
    let sawLinked = false;
    for (const outcome of this.list(agentId)) {
      if (!outcome.linkedTaskIds.includes(taskId)) continue;
      sawLinked = true;
      if (outcome.state === "active") return false;
    }
    return sawLinked;
  }

  listForSummaryWindow(agentId: string, startIso: string, endIso: string): StoredAgentOutcome[] {
    return this.list(agentId).filter((outcome) => {
      const inCompleted =
        outcome.completedAt !== null && outcome.completedAt >= startIso && outcome.completedAt < endIso;
      const hasEvidence = outcome.recentEvidence.some(
        (entry) => entry.occurredAt >= startIso && entry.occurredAt < endIso,
      );
      return inCompleted || hasEvidence;
    });
  }

  #monotonicIso(previousIso: string): string {
    const nowIso = this.#now().toISOString();
    if (nowIso > previousIso) return nowIso;
    const prevMs = Date.parse(previousIso);
    return Number.isNaN(prevMs) ? nowIso : new Date(prevMs + 1).toISOString();
  }
}
