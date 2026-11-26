import {
  AGENT_OUTCOME_AIM_LIMIT,
  AGENT_OUTCOME_LINK_LIMIT,
  AGENT_OUTCOME_SOURCE_KINDS,
  AGENT_OUTCOME_STORED_STATES,
  AGENT_OUTCOME_SUMMARY_PERIODS,
  AGENT_OUTCOME_TITLE_LIMIT,
  type AgentOutcomeSourceKind,
  type AgentOutcomeStoredState,
  type AgentOutcomeSummaryInput,
  type AgentOutcomeSummaryPeriod,
  type CreateAgentOutcomeInput,
  type DeleteAgentOutcomeInput,
  type UpdateAgentOutcomeInput,
} from "@openbot/contracts/ipc";
import { isNumber, isString } from "@openbot/contracts/runtime-values";
import { isObject, requireString } from "./validation";

function optionalProjectId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return requireString(value, "projectId");
}

function optionalIdList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > AGENT_OUTCOME_LINK_LIMIT) {
    throw new Error(`${field} is invalid.`);
  }
  return value.map((item) => requireString(item, field));
}

function optionalSourceKind(value: unknown): AgentOutcomeSourceKind | undefined {
  if (value === undefined) return undefined;
  if (isString(value) && AGENT_OUTCOME_SOURCE_KINDS.some((candidate) => candidate === value)) {
    return AGENT_OUTCOME_SOURCE_KINDS.find((candidate) => candidate === value);
  }
  throw new Error("sourceKind is invalid.");
}

function optionalStoredState(value: unknown): AgentOutcomeStoredState | undefined {
  if (value === undefined) return undefined;
  if (isString(value) && AGENT_OUTCOME_STORED_STATES.some((candidate) => candidate === value)) {
    return AGENT_OUTCOME_STORED_STATES.find((candidate) => candidate === value);
  }
  throw new Error("state is invalid.");
}

export function parseCreateAgentOutcome(value: unknown): CreateAgentOutcomeInput {
  if (!isObject(value)) throw new Error("Invalid outcome creation request.");
  const agentId = requireString(value.agentId, "agentId");
  const title = requireString(value.title, "title", AGENT_OUTCOME_TITLE_LIMIT);
  const aim = requireString(value.aim, "aim", AGENT_OUTCOME_AIM_LIMIT);
  const projectId = optionalProjectId(value.projectId);
  const linkedTaskIds = optionalIdList(value.linkedTaskIds, "linkedTaskIds");
  const linkedRoutineIds = optionalIdList(value.linkedRoutineIds, "linkedRoutineIds");
  const sourceKind = optionalSourceKind(value.sourceKind);
  return {
    agentId,
    title,
    aim,
    ...(projectId === undefined ? {} : { projectId }),
    ...(linkedTaskIds === undefined ? {} : { linkedTaskIds }),
    ...(linkedRoutineIds === undefined ? {} : { linkedRoutineIds }),
    ...(sourceKind === undefined ? {} : { sourceKind }),
  };
}

export function parseDeleteAgentOutcome(value: unknown): DeleteAgentOutcomeInput {
  if (!isObject(value)) throw new Error("Invalid outcome deletion request.");
  const revision = value.expectedRevision;
  if (!isNumber(revision) || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("expectedRevision must be a non-negative integer.");
  }
  return {
    agentId: requireString(value.agentId, "agentId"),
    outcomeId: requireString(value.outcomeId, "outcomeId"),
    expectedRevision: revision,
  };
}

export function parseUpdateAgentOutcome(value: unknown): UpdateAgentOutcomeInput {
  if (!isObject(value)) throw new Error("Invalid outcome update request.");
  const base = parseDeleteAgentOutcome(value);
  const title = value.title === undefined ? undefined : requireString(value.title, "title", AGENT_OUTCOME_TITLE_LIMIT);
  const aim = value.aim === undefined ? undefined : requireString(value.aim, "aim", AGENT_OUTCOME_AIM_LIMIT);
  const projectId = optionalProjectId(value.projectId);
  const state = optionalStoredState(value.state);
  const linkedTaskIds = optionalIdList(value.linkedTaskIds, "linkedTaskIds");
  const linkedRoutineIds = optionalIdList(value.linkedRoutineIds, "linkedRoutineIds");
  return {
    ...base,
    ...(title === undefined ? {} : { title }),
    ...(aim === undefined ? {} : { aim }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(state === undefined ? {} : { state }),
    ...(linkedTaskIds === undefined ? {} : { linkedTaskIds }),
    ...(linkedRoutineIds === undefined ? {} : { linkedRoutineIds }),
  };
}

function requireSummaryPeriod(value: unknown): AgentOutcomeSummaryPeriod {
  if (isString(value) && AGENT_OUTCOME_SUMMARY_PERIODS.some((candidate) => candidate === value)) {
    const matched = AGENT_OUTCOME_SUMMARY_PERIODS.find((candidate) => candidate === value);
    if (matched) return matched;
  }
  throw new Error("period is invalid.");
}

export function parseAgentOutcomeSummaryInput(value: unknown): AgentOutcomeSummaryInput {
  if (!isObject(value)) throw new Error("Invalid outcome summary request.");
  const agentId = requireString(value.agentId, "agentId");
  const period = requireSummaryPeriod(value.period);
  const referenceDate =
    value.referenceDate === undefined ? undefined : requireString(value.referenceDate, "referenceDate", 64);
  const timezone = value.timezone === undefined ? undefined : requireString(value.timezone, "timezone", 128);
  return {
    agentId,
    period,
    ...(referenceDate === undefined ? {} : { referenceDate }),
    ...(timezone === undefined ? {} : { timezone }),
  };
}
