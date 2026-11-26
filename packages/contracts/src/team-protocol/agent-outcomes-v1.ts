import { INPUT_LIMITS } from "../input-limits";
import {
  AGENT_OUTCOME_AIM_LIMIT,
  AGENT_OUTCOME_EVIDENCE_LIMIT,
  AGENT_OUTCOME_EVIDENCE_SOURCES,
  AGENT_OUTCOME_EVIDENCE_STATUSES,
  AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT,
  AGENT_OUTCOME_LINK_LIMIT,
  AGENT_OUTCOME_NEEDS_USER_KINDS,
  AGENT_OUTCOME_PROJECT_LIMIT,
  AGENT_OUTCOME_SOURCE_KINDS,
  AGENT_OUTCOME_STATES,
  AGENT_OUTCOME_STORED_STATES,
  AGENT_OUTCOME_SUGGESTION_LIMIT,
  AGENT_OUTCOME_SUGGESTION_SOURCES,
  AGENT_OUTCOME_SUMMARY_ITEM_LIMIT,
  AGENT_OUTCOME_SUMMARY_PERIODS,
  AGENT_OUTCOME_SUMMARY_ROUTINE_LIMIT,
  AGENT_OUTCOME_SUMMARY_SETTLED_ROUTINE_STATUSES,
  AGENT_OUTCOME_TITLE_LIMIT,
} from "../ipc-outcomes";
import { isDynamicRecord, isString } from "../runtime-values";
import {
  adminRoute,
  boolean,
  count,
  empty,
  fields,
  identifier,
  list,
  nullable,
  type OptionalRouteCodec,
  oneOf,
  string,
} from "./admin-wire";

export const AGENT_OUTCOMES_CAPABILITY = "agent-outcomes-v1";
export const AGENT_OUTCOMES_ROUTES = {
  list: "/v1/agent-outcomes/list",
  create: "/v1/agent-outcomes/create",
  update: "/v1/agent-outcomes/update",
  delete: "/v1/agent-outcomes/delete",
  summary: "/v1/agent-outcomes/summary",
} as const;

const time = string(64);
const title = string(AGENT_OUTCOME_TITLE_LIMIT);
const aim = string(AGENT_OUTCOME_AIM_LIMIT);
const idList = list(identifier, AGENT_OUTCOME_LINK_LIMIT);

const evidence = fields({
  eventId: identifier,
  sourceType: oneOf(...AGENT_OUTCOME_EVIDENCE_SOURCES),
  sourceId: identifier,
  status: oneOf(...AGENT_OUTCOME_EVIDENCE_STATUSES),
  summary: string(AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT),
  occurredAt: time,
});

const needsUser = fields({
  kind: oneOf(...AGENT_OUTCOME_NEEDS_USER_KINDS),
  requestId: nullable(identifier),
  waitId: nullable(identifier),
  taskId: nullable(identifier),
  routineId: nullable(identifier),
  summary: string(AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT),
  draftText: aim,
});

const outcome = fields({
  id: identifier,
  agentId: identifier,
  title,
  aim,
  projectId: nullable(identifier),
  state: oneOf(...AGENT_OUTCOME_STATES),
  revision: count,
  linkedTaskIds: idList,
  linkedRoutineIds: idList,
  recentEvidence: list(evidence, AGENT_OUTCOME_EVIDENCE_LIMIT),
  needsUser: nullable(needsUser),
  sourceKind: oneOf(...AGENT_OUTCOME_SOURCE_KINDS),
  createdAt: time,
  updatedAt: time,
  completedAt: nullable(time),
});

const suggestion = fields({
  suggestionId: identifier,
  title,
  aim,
  projectId: nullable(identifier),
  linkedTaskIds: idList,
  linkedRoutineIds: idList,
  sourceKind: oneOf(...AGENT_OUTCOME_SUGGESTION_SOURCES),
  reason: string(AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT),
});

const state = fields({
  agentId: identifier,
  limit: count,
  writable: boolean,
  projects: list(fields({ id: identifier, name: string(INPUT_LIMITS.path) }), AGENT_OUTCOME_PROJECT_LIMIT),
  outcomes: list(outcome, 128),
  suggestions: list(suggestion, AGENT_OUTCOME_SUGGESTION_LIMIT),
});

export const AGENT_OUTCOMES_CODECS: ReadonlyMap<string, OptionalRouteCodec> = new Map([
  [AGENT_OUTCOMES_ROUTES.list, adminRoute(fields({ agentId: identifier }), state)],
  [
    AGENT_OUTCOMES_ROUTES.create,
    adminRoute(
      fields(
        { agentId: identifier, title, aim },
        {
          projectId: nullable(identifier),
          linkedTaskIds: idList,
          linkedRoutineIds: idList,
          sourceKind: oneOf(...AGENT_OUTCOME_SOURCE_KINDS),
        },
      ),
      outcome,
    ),
  ],
  [
    AGENT_OUTCOMES_ROUTES.update,
    adminRoute(
      fields(
        { agentId: identifier, outcomeId: identifier, expectedRevision: count },
        {
          title,
          aim,
          projectId: nullable(identifier),
          state: oneOf(...AGENT_OUTCOME_STORED_STATES),
          linkedTaskIds: idList,
          linkedRoutineIds: idList,
        },
      ),
      outcome,
    ),
  ],
  [
    AGENT_OUTCOMES_ROUTES.delete,
    adminRoute(fields({ agentId: identifier, outcomeId: identifier, expectedRevision: count }), empty),
  ],
  [
    AGENT_OUTCOMES_ROUTES.summary,
    adminRoute(
      fields(
        { agentId: identifier, period: oneOf(...AGENT_OUTCOME_SUMMARY_PERIODS) },
        { referenceDate: time, timezone: string(128) },
      ),
      fields({
        agentId: identifier,
        period: oneOf(...AGENT_OUTCOME_SUMMARY_PERIODS),
        timezone: string(128),
        windowStart: time,
        windowEnd: time,
        windowLabel: time,
        generatedAt: time,
        readOnly: boolean,
        counts: fields({
          outcomesActive: count,
          outcomesNeedsUser: count,
          outcomesCompletedInWindow: count,
          evidenceSettledInWindow: count,
          routineRunsSucceeded: count,
          routineRunsFailed: count,
          routineRunsInterrupted: count,
          routineRunsCancelled: count,
        }),
        completedOutcomes: list(
          fields({
            outcomeId: identifier,
            title,
            state: oneOf(...AGENT_OUTCOME_STATES),
            completedInWindow: boolean,
            settledEvidenceCount: count,
            latestSummary: nullable(string(AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT)),
            latestOccurredAt: nullable(time),
          }),
          AGENT_OUTCOME_SUMMARY_ITEM_LIMIT,
        ),
        progressedOutcomes: list(
          fields({
            outcomeId: identifier,
            title,
            state: oneOf(...AGENT_OUTCOME_STATES),
            completedInWindow: boolean,
            settledEvidenceCount: count,
            latestSummary: nullable(string(AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT)),
            latestOccurredAt: nullable(time),
          }),
          AGENT_OUTCOME_SUMMARY_ITEM_LIMIT,
        ),
        needsUserOutcomes: list(
          fields({
            outcomeId: identifier,
            title,
            state: oneOf(...AGENT_OUTCOME_STATES),
            completedInWindow: boolean,
            settledEvidenceCount: count,
            latestSummary: nullable(string(AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT)),
            latestOccurredAt: nullable(time),
          }),
          AGENT_OUTCOME_SUMMARY_ITEM_LIMIT,
        ),
        routineActivity: list(
          fields({
            routineId: identifier,
            routineName: title,
            succeededCount: count,
            failedCount: count,
            interruptedCount: count,
            cancelledCount: count,
            latestStatus: oneOf(...AGENT_OUTCOME_SUMMARY_SETTLED_ROUTINE_STATUSES),
            latestOccurredAt: time,
            latestError: nullable(string(AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT)),
          }),
          AGENT_OUTCOME_SUMMARY_ROUTINE_LIMIT,
        ),
      }),
    ),
  ],
]);

export type AgentOutcomesEvent = {
  type: "outcomes-changed";
  agentId: string;
};

export function agentOutcomesEvent(input: unknown): AgentOutcomesEvent | null {
  if (!isDynamicRecord(input) || input.type !== "outcomes-changed") return null;
  if (!isString(input.agentId) || !input.agentId.length || input.agentId.length > INPUT_LIMITS.identifier)
    throw new Error("Invalid agent outcomes event.");
  return { type: "outcomes-changed", agentId: input.agentId };
}
